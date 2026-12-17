import { describe, expect, it } from "vitest";

import {
  alignLeak,
  blindDecode,
  blur,
  collectPieces,
  estimateShading,
  evidenceFor,
  falseMatchBound,
  FEATURES,
  fitWarp,
  footageNeeded,
  type FrameMeasure,
  type Gray,
  IDENTITY,
  MATCH_AGREEMENT,
  MATCH_P,
  measureFrame,
  type MeasureInput,
  type PieceMeasure,
  preferenceOver,
  signsCache,
  signTail,
  storedTimeOf,
  toSignal,
  verdictOf,
  type Warp,
  warpPoint,
} from "./forensic-detect";
import {
  basisAt,
  CODED_BITS,
  encodePayload,
  markKey,
  type MarkWindow,
  pieceChips,
  pieceSigns,
  slotBit,
  SLOTS,
} from "./forensic-mark";

let seed = 99;
function random(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}

const key = markKey(Buffer.alloc(32, 7));
const media = "11111111-1111-1111-1111-111111111111";
const signsOf = signsCache((piece) => pieceSigns(key, media, piece));

/** A smooth random picture, as a function of (u, v) in 0..1. */
function scene(): (u: number, v: number) => number {
  const waves = Array.from({ length: 5 }, () => ({
    fx: 1 + random() * 6,
    fy: 1 + random() * 5,
    phase: random() * 6,
    amp: 15 + random() * 25,
  }));
  const base = 60 + random() * 100;
  return (u, v) =>
    Math.max(
      0,
      Math.min(
        255,
        base +
          waves.reduce(
            (a, w) =>
              a + w.amp * Math.sin(w.fx * u * 6 + w.fy * v * 5 + w.phase),
            0,
          ),
      ),
    );
}

function render(
  width: number,
  height: number,
  f: (u: number, v: number) => number,
): Gray {
  const data = new Float32Array(width * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      data[y * width + x] = f((x + 0.5) / width, (y + 0.5) / height);
    }
  }
  return { width, height, data };
}

/** Exact P(Σ ε_i w_i ≥ s) by enumeration. */
function exactTail(weights: number[], s: number): number {
  let hits = 0;
  const n = weights.length;
  for (let mask = 0; mask < 1 << n; mask++) {
    let sum = 0;
    for (let i = 0; i < n; i++)
      sum += mask & (1 << i) ? weights[i] : -weights[i];
    if (sum >= s - 1e-12) hits++;
  }
  return hits / (1 << n);
}

describe("signTail", () => {
  it("bounds the exact sign-flip tail closely from above", () => {
    for (let trial = 0; trial < 20; trial++) {
      const weights = Array.from({ length: 14 }, () => random() * 2);
      const total = weights.reduce((a, b) => a + b, 0);
      const s = total * (0.1 + random() * 0.7);
      const tail = signTail(weights, s);
      expect(tail).toBeGreaterThanOrEqual(exactTail(weights, s) - 1e-12);
      expect(tail).toBeLessThanOrEqual(
        exactTail(weights, s - total * 0.01) + 1e-12,
      );
    }
  });

  it("handles the edges", () => {
    expect(signTail([1, 2, 3], 0)).toBe(1);
    expect(signTail([1, 2, 3], 6)).toBeCloseTo(1 / 8, 9);
    expect(signTail([1, 2, 3], 6.01)).toBe(0);
    expect(signTail([], 1)).toBe(0);
  });

  it("falls back to Hoeffding for many terms", () => {
    const weights = new Array(200).fill(1);
    expect(signTail(weights, 40)).toBeCloseTo(Math.exp(-1600 / 400), 9);
  });
});

/** Synthetic leaked frames of `pieces` stored pieces (4 s each, 5 frames). */
function leakFrames(options: {
  code: string;
  pieces: number;
  gamma?: number;
  noise?: number;
  vignette?: boolean;
  /** Strength per pattern, in levels (the real encoder leaves ~0.5–0.8). */
  strength?: number;
}): { inputs: MeasureInput[]; times: number[]; windows: MarkWindow[] } {
  const W = 96;
  const H = 54;
  const coded = encodePayload(options.code);
  const inputs: MeasureInput[] = [];
  const times: number[] = [];
  const windows: MarkWindow[] = [];
  for (let piece = 0; piece < options.pieces; piece++) {
    windows.push({ piece, start: piece * 4, end: piece * 4 + 4 });
    const chips = pieceChips(signsOf(piece), coded, piece);
    const f = scene();
    for (let k = 0; k < 5; k++) {
      const original = render(W, H, f);
      const leak = render(W, H, (u, v) => {
        let mark = 0;
        for (let j = 0; j < SLOTS; j++) mark += chips[j] * basisAt(j, u, v);
        let value = f(u, v) + (options.strength ?? 0.7) * mark;
        if (options.vignette) {
          const r = Math.hypot(u - 0.5, v - 0.5) / Math.SQRT1_2;
          value *= Math.cos((Math.PI / 5) * r) ** 4;
        }
        value = 255 * (Math.max(0, value) / 255) ** (options.gamma ?? 1);
        return value + (random() - 0.5) * 2 * (options.noise ?? 1);
      });
      inputs.push({
        original: blur(original, 1),
        leak: blur(leak, 1),
        regional: blur(original, 4),
      });
      times.push(piece * 4 + 1.2 + k * 0.4);
    }
  }
  return { inputs, times, windows };
}

function measureAll(
  frames: ReturnType<typeof leakFrames>,
  shade = false,
): FrameMeasure[] {
  const shading = shade ? estimateShading(frames.inputs, IDENTITY) : null;
  return frames.inputs.flatMap((input, i) => {
    const m = measureFrame(input, IDENTITY, shading);
    return m ? [{ leakTime: frames.times[i], time: frames.times[i], m }] : [];
  });
}

const one = (code: string) => {
  const coded = encodePayload(code);
  return () => [coded];
};

describe("measuring and scoring", () => {
  const frames = leakFrames({
    code: "AB12CD",
    pieces: 12,
    gamma: 0.8,
    noise: 2,
  });
  const pieces = collectPieces(measureAll(frames), frames.windows);

  it("finds the right code with a tiny chance of error", () => {
    expect(pieces).toHaveLength(12);
    const right = evidenceFor(pieces, signsOf, one("AB12CD"));
    expect(right.agreement).toBeGreaterThan(0.8);
    expect(falseMatchBound(right.p, 10)).toBeLessThan(1e-12);
    expect(verdictOf(right, 10, null)).toBe("match");
  });

  it("does not match another code", () => {
    for (const code of ["XY34ZK", "000000", "QRS7TV"]) {
      const wrong = evidenceFor(pieces, signsOf, one(code));
      expect(falseMatchBound(wrong.p, 10)).toBeGreaterThan(MATCH_P);
    }
    // An unrelated code that happens to share 66 of 96 coded bits (1 pair
    // in ~2000) fits partly, but is never called a match.
    const near = evidenceFor(pieces, signsOf, one("8Y22NQ"));
    expect(near.agreement).toBeLessThan(MATCH_AGREEMENT);
    expect(verdictOf(near, 10, null)).not.toBe("match");
  });

  it("a viewer with several codes still matches when one of them is right", () => {
    const both = [encodePayload("AB12CD"), encodePayload("XY34ZK")];
    const viewer = evidenceFor(pieces, signsOf, () => both);
    expect(falseMatchBound(viewer.p, 10)).toBeLessThan(1e-6);
  });

  it("decodes the code without candidates from 12 pieces", () => {
    const blind = blindDecode(pieces, signsOf);
    expect(blind.bitsSeen).toBe(96);
    expect(blind.code).toBe("AB12CD");
  });

  it("says how much footage was needed", () => {
    const seconds = footageNeeded(pieces, signsOf, one("AB12CD"), 10);
    expect(seconds).not.toBeNull();
    expect(seconds!).toBeLessThan(20);
  });

  it("flags a strong mark whose code no candidate has", () => {
    const wrong = evidenceFor(pieces, signsOf, one("AB12CE"));
    const blind = blindDecode(pieces, signsOf);
    // One character away: 74 of 96 coded bits shared, so it fits well on
    // its own, but far worse than the code the mark itself spells.
    expect(falseMatchBound(wrong.p, 2)).toBeLessThan(1e-2);
    expect(verdictOf(wrong, 2, blind.agreement)).toBe("other-code");
    expect(verdictOf(null, 2, null)).toBe("none");
  });

  it("finds nothing in an unmarked copy", () => {
    const plain = leakFrames({
      code: "AB12CD",
      pieces: 12,
      strength: 0,
      noise: 2,
    });
    const none = collectPieces(measureAll(plain), plain.windows);
    for (const code of ["AB12CD", "XY34ZK"]) {
      const e = evidenceFor(none, signsOf, one(code));
      expect(falseMatchBound(e.p, 10)).toBeGreaterThan(MATCH_P);
    }
    expect(blindDecode(none, signsOf).code).toBeNull();
  });

  it("undoes a filmed screen's vignetting", () => {
    const filmed = leakFrames({
      code: "XY34ZK",
      pieces: 10,
      vignette: true,
      gamma: 0.9,
      noise: 2,
    });
    const shaded = collectPieces(measureAll(filmed, true), filmed.windows);
    const e = evidenceFor(shaded, signsOf, one("XY34ZK"));
    expect(falseMatchBound(e.p, 10)).toBeLessThan(MATCH_P);
  });
});

describe("registration", () => {
  it("recovers a scale and shift of the picture inside the leak", () => {
    const truth: Warp = [-0.15, 0, 0.04, 0, -0.12, -0.03, 0, 0];
    const scenes = Array.from({ length: 6 }, scene);
    // leak(X) = original(u) where X = warpPoint(truth, u): invert for x, y.
    const inverse = (X: number, Y: number): [number, number] => [
      (X - 0.5 - truth[2]) / (1 + truth[0]) + 0.5,
      (Y - 0.5 - truth[5]) / (1 + truth[4]) + 0.5,
    ];
    const pairsAt = (sigma: number) =>
      scenes.map((f) => ({
        original: blur(render(96, 54, f), sigma),
        leak: blur(
          render(96, 54, (X, Y) => {
            const [u, v] = inverse(X, Y);
            return u < 0 || u > 1 || v < 0 || v > 1 ? 0 : f(u, v);
          }),
          sigma,
        ),
      }));
    const { warp } = fitWarp(pairsAt);
    const [x, y] = warpPoint(warp, 0.2, 0.8);
    const [tx, ty] = warpPoint(truth, 0.2, 0.8);
    // Within about a pixel of the 96×54 frames.
    expect(Math.abs(x - tx)).toBeLessThan(0.015);
    expect(Math.abs(y - ty)).toBeLessThan(0.02);
  });
});

describe("time alignment", () => {
  function features(n: number): Float32Array[] {
    let state = new Float32Array(FEATURES).map(() => random() * 100);
    return Array.from({ length: n }, (_, i) => {
      // A cut every ~3 s, slow drift between.
      if (i % 30 === 0) state = state.map(() => random() * 255);
      state = state.map((v) => v + (random() - 0.5) * 4);
      return state.slice();
    });
  }

  it("places an excerpt in the video", () => {
    const whole = features(1200); // 120 s at 10 Hz
    const times = whole.map((_, i) => 1.4 + i / 10);
    const original = toSignal(times, whole);
    // Seconds 33.3..93.3 of the video, re-zeroed, with noise.
    const part = whole
      .slice(333, 933)
      .map((f) => f.map((v) => v + (random() - 0.5) * 6));
    const leak = toSignal(
      part.map((_, i) => i / 10),
      part,
    );
    const aligned = alignLeak(leak, original);
    expect(aligned).not.toBeNull();
    expect(aligned!.z).toBeGreaterThan(8);
    for (const w of aligned!.windows) {
      expect(Math.abs(w.offset - (1.4 + 33.3))).toBeLessThan(0.06);
    }
    expect(storedTimeOf(aligned!.windows, 10)).toBeCloseTo(44.7, 1);
    expect(storedTimeOf(aligned!.windows, 1000)).toBeNull();
  });
});

/** Pieces whose measures are `gain` × the chips `coded` gives each slot. */
function idealPieces(
  coded: number[],
  pieces: number,
  gain: (j: number) => number = () => 1,
): PieceMeasure[] {
  return Array.from({ length: pieces }, (_, piece) => ({
    piece,
    y: pieceChips(signsOf(piece), coded, piece).map((c, j) => c * gain(j)),
    weight: 1,
    frames: 5,
    leakFrom: piece * 4,
    leakTo: piece * 4 + 3.6,
  }));
}

describe("guards", () => {
  it("doesn't name a viewer the leak can't tell from another", () => {
    const a = encodePayload("AB12CD");
    // B differs from A only in bits that pieces 0..2 don't carry.
    const used = new Set<number>();
    for (let piece = 0; piece < 3; piece++) {
      for (let j = 0; j < SLOTS; j++) used.add(slotBit(piece, j));
    }
    const b = a.map((bit, i) => (used.has(i) ? bit : 1 - bit));
    const pieces = idealPieces(a, 3);
    const ofA = () => [a];
    const ofB = () => [b];
    const best = evidenceFor(pieces, signsOf, ofA);
    expect(evidenceFor(pieces, signsOf, ofB).p).toBe(best.p);
    expect(verdictOf(best, 4, null)).toBe("match");
    const rival = preferenceOver(pieces, signsOf, ofA, ofB);
    expect(rival).toBe(1);
    expect(verdictOf(best, 4, null, rival)).toBe("possible");
    // With pieces where they differ, A is clearly preferred.
    const longer = idealPieces(a, 12);
    expect(preferenceOver(longer, signsOf, ofA, ofB)).toBeLessThan(1e-6);
  });

  it("counts footage only from where two look-alike viewers separate", () => {
    const a = encodePayload("AB12CD");
    const used = new Set<number>();
    for (let piece = 0; piece < 3; piece++) {
      for (let j = 0; j < SLOTS; j++) used.add(slotBit(piece, j));
    }
    // B agrees with A on every bit pieces 0..2 carry, differs on the rest.
    const b = a.map((bit, i) => (used.has(i) ? bit : 1 - bit));
    const pieces = idealPieces(a, 12);
    const alone = footageNeeded(pieces, signsOf, () => [a], 2);
    expect(alone).not.toBeNull();
    expect(alone!).toBeLessThan(pieces[2].leakTo);
    // Piece 3 is the first that tells them apart (8 differing patterns).
    expect(footageNeeded(pieces, signsOf, () => [a], 2, [() => [b]])).toBe(
      pieces[3].leakTo - pieces[0].leakFrom,
    );
    // Only the first 3 pieces: never separated, so no length.
    expect(
      footageNeeded(pieces.slice(0, 3), signsOf, () => [a], 2, [() => [b]]),
    ).toBeNull();
    // A rival that doesn't fit at all is no reason to wait.
    const other = encodePayload("ZZ99QQ");
    expect(footageNeeded(pieces, signsOf, () => [a], 2, [() => [other]])).toBe(
      alone,
    );
  });

  it("reports no footage length for a fit too weak to name", () => {
    const a = encodePayload("AB12CD");
    // 5 of 8 patterns as expected, 3 against: agreement 0.25.
    const pieces = idealPieces(a, 40, (j) => (j < 5 ? 1 : -1));
    const e = evidenceFor(pieces, signsOf, () => [a]);
    expect(e.agreement).toBeCloseTo(0.25, 9);
    expect(falseMatchBound(e.p, 2)).toBeLessThan(MATCH_P);
    expect(verdictOf(e, 2, null)).toBe("possible");
    expect(footageNeeded(pieces, signsOf, () => [a], 2)).toBeNull();
  });

  it("reads no code from pieces without evidence", () => {
    const empty = Array.from({ length: 12 }, (_, piece) => ({
      piece,
      y: new Array(SLOTS).fill(0),
      weight: 0,
      frames: 1,
      leakFrom: piece * 4,
      leakTo: piece * 4,
    }));
    expect(blindDecode(empty, signsOf)).toEqual({
      code: null,
      agreement: 0,
      bitsSeen: 0,
    });
    // 11 pieces: 88 bits, not enough.
    const short = idealPieces(encodePayload("AB12CD"), 11);
    const partial = blindDecode(short, signsOf);
    expect(partial.code).toBeNull();
    expect(partial.bitsSeen).toBe(88);
    expect(
      blindDecode(idealPieces(encodePayload("AB12CD"), 12), signsOf),
    ).toMatchObject({
      code: "AB12CD",
      bitsSeen: CODED_BITS,
    });
  });

  it("keeps a still stretch at its neighbour's shift without searching", () => {
    let state = new Float32Array(FEATURES).map(() => random() * 100);
    const whole = Array.from({ length: 1200 }, (_, i) => {
      if (i % 30 === 0) state = state.map(() => random() * 255);
      state = state.map((v) => v + (random() - 0.5) * 4);
      return state.slice();
    });
    const original = toSignal(
      whole.map((_, i) => i / 10),
      whole,
    );
    // 30 s that move, then 90 s of one frozen frame.
    const part = [
      ...whole.slice(200, 500),
      ...Array.from({ length: 900 }, () => whole[499].slice()),
    ];
    const leak = toSignal(
      part.map((_, i) => i / 10),
      part,
    );
    const started = Date.now();
    const aligned = alignLeak(leak, original)!;
    expect(Date.now() - started).toBeLessThan(2000);
    for (const w of aligned.windows) {
      expect(Math.abs(w.offset - 20)).toBeLessThan(0.06);
    }
  });
});
