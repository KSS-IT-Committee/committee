import { describe, expect, it } from "vitest";

import {
  alternativePlacement,
  AUDIO_SAMPLE_RATE,
  audioBands,
  audioFeatures,
  coarseVisualFeatures,
  coarseVisualRows,
  corrAt,
  downsample,
  findPlacements,
  placeSameLeak,
  refineOffset,
  registeredFeatures,
  registeredPoints,
  registeredRows,
  type Series,
  seriesLength,
  shrinkGray,
  standardize,
  storedTimeOf,
} from "./forensic-align";

// mulberry32: a long period matters here (minutes of noise).
let seed = 7;
function random(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

/** Notes of random pitch, length and loudness, with a little noise. */
function music(seconds: number): Float32Array {
  const pcm = new Float32Array(Math.round(seconds * AUDIO_SAMPLE_RATE));
  let at = 0;
  while (at < pcm.length) {
    const length = Math.round((0.1 + random() * 0.4) * AUDIO_SAMPLE_RATE);
    const f1 = 150 + random() * 1500;
    const f2 = f1 * (1.5 + random());
    const amp = random() < 0.15 ? 0 : 0.05 + random() * 0.3;
    for (let i = 0; i < length && at + i < pcm.length; i++) {
      const t = i / AUDIO_SAMPLE_RATE;
      const env = Math.min(1, i / 80) * Math.exp(-t * 3);
      pcm[at + i] =
        amp *
          env *
          (Math.sin(2 * Math.PI * f1 * t) +
            0.5 * Math.sin(2 * Math.PI * f2 * t)) +
        (random() - 0.5) * 0.002;
    }
    at += length;
  }
  return pcm;
}

const join = (...parts: Float32Array[]) => {
  const out = new Float32Array(parts.reduce((s, p) => s + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

const cut = (pcm: Float32Array, from: number, to: number) =>
  pcm.slice(
    Math.round(from * AUDIO_SAMPLE_RATE),
    Math.round(to * AUDIO_SAMPLE_RATE),
  );

/** Quieter, with room echo and hiss: a phone filming the speaker. */
function roomy(pcm: Float32Array): Float32Array {
  const out = new Float32Array(pcm.length);
  const echoes = [
    [0, 0.3],
    [0.023, 0.2],
    [0.061, 0.12],
    [0.113, 0.08],
  ];
  for (const [delay, gain] of echoes) {
    const d = Math.round(delay * AUDIO_SAMPLE_RATE);
    for (let i = d; i < out.length; i++) out[i] += gain * pcm[i - d];
  }
  for (let i = 0; i < out.length; i++) out[i] += (random() - 0.5) * 0.01;
  return out;
}

const coarseSound = (pcm: Float32Array, start = 0) =>
  downsample(audioFeatures(audioBands(pcm, start)), 5);

describe("standardize", () => {
  it("zeroes a flat channel and missing samples", () => {
    const s: Series = {
      rate: 10,
      start: 0,
      values: [
        new Float32Array(100).fill(3),
        Float32Array.from({ length: 100 }, (_, i) =>
          i === 50 ? NaN : Math.sin(i),
        ),
      ],
    };
    const out = standardize(s, 1);
    expect(out.values[0].every((v) => v === 0)).toBe(true);
    expect(out.values[1][50]).toBe(0);
    const sd = Math.sqrt(
      out.values[1].reduce((a, v) => a + v * v, 0) / out.values[1].length,
    );
    expect(sd).toBeCloseTo(1, 1);
  });
});

describe("shrinkGray", () => {
  it("averages the area each pixel covers", () => {
    expect([
      ...shrinkGray(
        Uint8Array.from([0, 10, 20, 30, 40, 50, 60, 70]),
        4,
        2,
        2,
        1,
      ),
    ]).toEqual([25, 45]);
    // 256×144 → 96×54 (not a whole ratio) keeps a ramp's mean and order.
    const w = 256;
    const h = 144;
    const ramp = Uint8Array.from({ length: w * h }, (_, i) => i % w);
    const small = shrinkGray(ramp, w, h, 96, 54);
    const mean = (a: Uint8Array) => a.reduce((s, v) => s + v, 0) / a.length;
    expect(mean(small)).toBeCloseTo(mean(ramp), 0);
    for (let x = 1; x < 96; x++) expect(small[x]).toBeGreaterThan(small[x - 1]);
  });
});

describe("placeSameLeak", () => {
  const at = (from: number, to: number, supported = true) => ({
    leakFrom: from,
    leakTo: to,
    offset: 0,
    supported,
    corr: 0,
    z: 0,
  });
  it("needs shared leak time, half a window or half of a short leak", () => {
    expect(placeSameLeak([at(0, 10), at(10, 20)], [at(5, 15)])).toBe(true);
    // A 4 s leak in two videos: all of it shared.
    expect(placeSameLeak([at(0, 4)], [at(0, 4)])).toBe(true);
    // Cut-together leak: each video places its own part.
    expect(placeSameLeak([at(0, 30)], [at(30, 60)])).toBe(false);
    expect(placeSameLeak([at(0, 30)], [at(28, 60)])).toBe(false);
    // Only windows that placed it count.
    expect(placeSameLeak([at(0, 10, false)], [at(0, 10)])).toBe(false);
  });
});

describe("corrAt", () => {
  it("compares a stretch only where most of it is inside the video", () => {
    const series = (values: number[]): Series => ({
      rate: 10,
      start: 0,
      values: [Float32Array.from(values)],
    });
    const leak = series(Array.from({ length: 10 }, (_, i) => Math.sin(i)));
    const video = series(
      Array.from({ length: 30 }, (_, i) => Math.sin(i - 20)),
    );
    expect(corrAt(leak, video, 20, 0, 10)).toBeCloseTo(1, 5);
    // 7 of 10 samples inside: compared; 3 of 10 (one end): not.
    expect(Number.isNaN(corrAt(leak, video, 23, 0, 10))).toBe(false);
    expect(Number.isNaN(corrAt(leak, video, 27, 0, 10))).toBe(true);
    expect(Number.isNaN(corrAt(leak, video, -7, 0, 10))).toBe(true);
  });
});

describe("placing by sound", () => {
  const a = music(180);
  const b = music(240);
  const c = music(120);

  it("finds an excerpt, quieter and echoing, to a few hundredths", () => {
    const videos = [coarseSound(b, 1.4), coarseSound(a, 1.4)];
    const leak = roomy(cut(a, 61.3, 121.3));
    const { placements } = findPlacements(coarseSound(leak), videos);
    expect(placements[0].video).toBe(1);
    expect(placements[0].alternatives).toHaveLength(0);
    for (const w of placements[0].windows) {
      expect(Math.abs(w.offset - 62.7)).toBeLessThan(0.06);
    }
    // And to the 20 ms of the fine features.
    const fine = refineOffset(
      audioFeatures(audioBands(leak, 0)),
      audioFeatures(audioBands(a, 1.4)),
      placements[0].windows[0].offset,
      0,
      10,
      0.15,
    );
    expect(Math.abs(fine!.offset - 62.7)).toBeLessThan(0.02);
  });

  it("keeps the same footage in another video as an alternative", () => {
    // Video 1 is a run-through with all of `a` in the middle.
    const videos = [coarseSound(a), coarseSound(join(b, a, c))];
    const leak = cut(a, 30, 70);
    const { placements } = findPlacements(coarseSound(leak), videos);
    expect(placements).toHaveLength(1);
    const p = placements[0];
    const places = [
      { video: p.video, offset: p.windows[0].offset },
      ...p.alternatives,
    ];
    expect(places).toHaveLength(2);
    const v0 = places.find((x) => x.video === 0)!;
    const v1 = places.find((x) => x.video === 1)!;
    expect(Math.abs(v0.offset - 30)).toBeLessThan(0.06);
    expect(Math.abs(v1.offset - 270)).toBeLessThan(0.06);
  });

  it("follows a leak cut together from two parts", () => {
    const videos = [coarseSound(b), coarseSound(a)];
    const leak = join(cut(a, 10, 40), cut(a, 120, 160));
    const { placements } = findPlacements(coarseSound(leak), videos);
    expect(placements[0].video).toBe(1);
    const w = placements[0].windows;
    expect(storedTimeOf(w, 5)! - 5).toBeCloseTo(10, 1);
    expect(storedTimeOf(w, 45)! - 45).toBeCloseTo(90, 1);
  });

  it("keeps a cut-together leak in one video when a part is also elsewhere", () => {
    // Video 0 holds the first part too (the same recording's first minute).
    const videos = [coarseSound(cut(a, 0, 60)), coarseSound(a)];
    const leak = join(cut(a, 10, 40), cut(a, 120, 160));
    const { windows, hypotheses, placements } = findPlacements(
      coarseSound(leak),
      videos,
    );
    expect(placements).toHaveLength(1);
    const p = placements[0];
    expect(p.video).toBe(1);
    expect(storedTimeOf(p.windows, 5)! - 5).toBeCloseTo(10, 1);
    expect(storedTimeOf(p.windows, 45)! - 45).toBeCloseTo(90, 1);
    // Video 0 stands in for the first part only.
    const other = p.alternatives.find((x) => x.video === 0)!;
    expect(other.of).toBeCloseTo(10, 0);
    // It names the first part's own windows.
    expect(Math.max(...other.part)).toBeLessThan(30);
    const alt = alternativePlacement(
      coarseSound(leak),
      windows,
      p,
      other,
      hypotheses,
    );
    expect(Math.max(...alt.windows.map((w) => w.leakTo))).toBeLessThanOrEqual(
      31,
    );
    expect(storedTimeOf(alt.windows, 5)! - 5).toBeCloseTo(10, 1);
  });

  it("puts each part where one video holds them all", () => {
    // The second part's best is video 2 (it holds only that part); the
    // first is in video 0 and 1; only video 1 has both.
    const videos = [
      coarseSound(cut(a, 0, 60)),
      coarseSound(a),
      coarseSound(cut(a, 100, 170)),
    ];
    const leak = join(cut(a, 10, 40), cut(a, 120, 160));
    const { placements } = findPlacements(coarseSound(leak), videos);
    expect(placements[0].video).toBe(1);
    expect(storedTimeOf(placements[0].windows, 5)! - 5).toBeCloseTo(10, 1);
    expect(storedTimeOf(placements[0].windows, 45)! - 45).toBeCloseTo(90, 1);
  });

  it("places nothing for sound no video has", () => {
    const videos = [coarseSound(a), coarseSound(b)];
    const { placements } = findPlacements(coarseSound(music(40)), videos);
    expect(placements).toHaveLength(0);
  });
});

/**
 * A fixed camera on a still room (`room`), people (blobs) moving about:
 * frames of width×height at 10 a second.
 */
function stage(seconds: number, people = 4) {
  const roomPattern = Array.from({ length: 6 }, () => ({
    fx: 1 + random() * 8,
    fy: 1 + random() * 6,
    phase: random() * 6,
    amp: 10 + random() * 20,
  }));
  const room = (u: number, v: number) =>
    110 +
    roomPattern.reduce(
      (s, w) => s + w.amp * Math.sin(w.fx * u * 6 + w.fy * v * 5 + w.phase),
      0,
    );
  const n = Math.round(seconds * 10);
  const paths = Array.from({ length: people }, () => {
    let x = random();
    let y = 0.4 + random() * 0.4;
    let vx = 0;
    let vy = 0;
    return Array.from({ length: n }, () => {
      vx = 0.9 * vx + (random() - 0.5) * 0.01;
      vy = 0.9 * vy + (random() - 0.5) * 0.006;
      x = Math.min(0.95, Math.max(0.05, x + vx));
      y = Math.min(0.9, Math.max(0.3, y + vy));
      return [x, y];
    });
  });
  return (t: number, u: number, v: number) => {
    const i = Math.min(n - 1, Math.max(0, Math.round(t * 10)));
    let value = room(u, v);
    for (const p of paths) {
      const [x, y] = p[i];
      const d = ((u - x) / 0.05) ** 2 + ((v - y) / 0.12) ** 2;
      if (d < 1) value = 40;
    }
    return value;
  };
}

/** Tiny frames of `scene` from `from` for `seconds`, framed like a leak. */
function film(
  scene: (t: number, u: number, v: number) => number,
  from: number,
  seconds: number,
  width: number,
  height: number,
  scale = 1,
) {
  const frames: Uint8Array[] = [];
  const times: number[] = [];
  for (let k = 0; k < Math.round(seconds * 10); k++) {
    const t = from + k / 10;
    const data = new Uint8Array(width * height);
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        // The picture at `scale`, centred, black around (a player).
        const u = ((x + 0.5) / width - 0.5) / scale + 0.5;
        const v = ((y + 0.5) / height - 0.5) / scale + 0.5;
        const inside = u >= 0 && u <= 1 && v >= 0 && v <= 1;
        data[y * width + x] = inside
          ? Math.max(0, Math.min(255, scene(t, u, v) + (random() - 0.5) * 4))
          : 0;
      }
    }
    frames.push(data);
    times.push(k / 10);
  }
  return { frames, times };
}

describe("placing by the picture's movement", () => {
  const room = stage(300);

  it("places a still room's excerpt by its people, not the room", () => {
    const original = film(room, 0, 300, 64, 36);
    const video = coarseVisualFeatures(
      original.times,
      coarseVisualRows(64, 36, original.frames),
    );
    const leak = film(room, 141.3, 40, 96, 54, 0.85);
    const series = coarseVisualFeatures(
      leak.times,
      coarseVisualRows(96, 54, leak.frames),
    );
    const { placements } = findPlacements(series, [video]);
    expect(placements[0].windows.length).toBeGreaterThanOrEqual(3);
    for (const w of placements[0].windows.filter((x) => x.supported)) {
      expect(Math.abs(w.offset - 141.3)).toBeLessThan(0.1);
    }
  });

  it("matches on the original's own grid through a warp", () => {
    const original = film(room, 0, 300, 64, 36);
    const points = registeredPoints();
    const sample = (frame: Uint8Array, w: number, h: number, scale: number) =>
      Float32Array.from(points, (p) => {
        // Where the original's point lands in the leaked frame.
        const x = ((p.u - 0.5) * scale + 0.5) * w - 0.5;
        const y = ((p.v - 0.5) * scale + 0.5) * h - 0.5;
        const xi = Math.max(0, Math.min(w - 1, Math.round(x)));
        const yi = Math.max(0, Math.min(h - 1, Math.round(y)));
        return frame[yi * w + xi];
      });
    const video = registeredFeatures(
      original.times,
      registeredRows(original.frames.map((f) => sample(f, 64, 36, 1))),
    );
    const leak = film(room, 200.4, 30, 96, 54, 0.7);
    const series = registeredFeatures(
      leak.times,
      registeredRows(leak.frames.map((f) => sample(f, 96, 54, 0.7))),
    );
    expect(seriesLength(series)).toBe(300);
    const { placements } = findPlacements(series, [video]);
    for (const w of placements[0].windows) {
      expect(Math.abs(w.offset - 200.4)).toBeLessThan(0.1);
    }
    expect(placements[0].meanZ).toBeGreaterThan(8);
  });

  it("doesn't carry a frozen stretch along", () => {
    const original = film(room, 0, 300, 64, 36);
    const video = coarseVisualFeatures(
      original.times,
      coarseVisualRows(64, 36, original.frames),
    );
    // 30 s that move, then 90 s of the last frame.
    const moving = film(room, 50, 30, 96, 54, 0.9);
    const frames = [
      ...moving.frames,
      ...Array.from({ length: 900 }, () => moving.frames.at(-1)!),
    ];
    const series = coarseVisualFeatures(
      frames.map((_, i) => i / 10),
      coarseVisualRows(96, 54, frames),
    );
    const { placements } = findPlacements(series, [video]);
    const covered = placements[0].windows;
    // The moving 30 s, and at most one window past it.
    expect(Math.max(...covered.map((w) => w.leakTo))).toBeLessThanOrEqual(40);
    for (const w of covered) expect(Math.abs(w.offset - 50)).toBeLessThan(0.1);
  });
});
