import { describe, expect, it } from "vitest";

import {
  BASIS,
  basisAt,
  bitsToCode,
  chipAmplitude,
  CODE_BITS,
  CODED_BITS,
  codeToBits,
  decodePayload,
  encodePayload,
  envelope,
  GRID_HEIGHT,
  GRID_WIDTH,
  lumaWeight,
  MARK_PEAK,
  markFilter,
  markKey,
  markWindows,
  pieceChips,
  pieceSigns,
  slotBit,
  SLOTS,
} from "./forensic-mark";

const key = markKey(Buffer.alloc(32, 7));
const media = "11111111-1111-1111-1111-111111111111";

let seed = 12345;
function random(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
function gauss(): number {
  return (
    Math.sqrt(-2 * Math.log(random() + 1e-12)) *
    Math.cos(2 * Math.PI * random())
  );
}

describe("payload", () => {
  it("round-trips a code through its bits", () => {
    const bits = codeToBits("AB12CD");
    expect(bits).toHaveLength(CODE_BITS);
    expect(bitsToCode(bits!)).toBe("AB12CD");
    expect(codeToBits("ab12cd")).toBeNull();
    expect(codeToBits("AB12C")).toBeNull();
    expect(codeToBits("AB12CI")).toBeNull(); // I is not in the alphabet
  });

  it("encodes to 96 bits and decodes them back", () => {
    const coded = encodePayload("XY34ZK");
    expect(coded).toHaveLength(CODED_BITS);
    const soft = coded.map((b) => (b ? 1 : -1));
    expect(decodePayload(soft)).toEqual({ code: "XY34ZK", agreement: 1 });
  });

  it("corrects hard bit errors", () => {
    const coded = encodePayload("7QRSTV");
    const soft = coded.map((b): number => (b ? 1 : -1));
    // Four scattered flips (the K=7 rate-1/2 code's free distance is 10).
    for (const i of [3, 30, 55, 80]) soft[i] = -soft[i];
    expect(decodePayload(soft).code).toBe("7QRSTV");
  });

  it("decodes soft values with heavy noise and missing bits", () => {
    let ok = 0;
    for (let trial = 0; trial < 50; trial++) {
      const code = Array.from(
        { length: 6 },
        () => "0123456789ABCDEFGHJKMNPQRSTVWXYZ"[Math.floor(random() * 32)],
      ).join("");
      const coded = encodePayload(code);
      // Eb/N0 ≈ 2 dB, and 10% of bits never seen.
      const soft = coded.map((b) =>
        random() < 0.1 ? 0 : (b ? 1 : -1) + gauss() * 0.75,
      );
      if (decodePayload(soft).code === code) ok++;
    }
    expect(ok).toBeGreaterThanOrEqual(45);
  });

  it("rejects noise: the CRC catches what Viterbi makes up", () => {
    let wrong = 0;
    for (let trial = 0; trial < 200; trial++) {
      const soft = Array.from({ length: CODED_BITS }, gauss);
      if (decodePayload(soft).code !== null) wrong++;
    }
    // 2^-12 per try; 200 tries should practically never pass.
    expect(wrong).toBeLessThanOrEqual(1);
  });
});

describe("patterns", () => {
  it("are smooth, zero-mean and orthogonal on the grid", () => {
    const n = 64;
    for (let a = 0; a < SLOTS; a++) {
      for (let b = a; b < SLOTS; b++) {
        let dot = 0;
        let mean = 0;
        for (let y = 0; y < n; y++) {
          for (let x = 0; x < n; x++) {
            const u = (x + 0.5) / n;
            const v = (y + 0.5) / n;
            dot += basisAt(a, u, v) * basisAt(b, u, v);
            mean += basisAt(a, u, v);
          }
        }
        if (a === b) expect(Math.abs(mean / n / n)).toBeLessThan(1e-9);
        else expect(Math.abs(dot / n / n)).toBeLessThan(1e-9);
      }
    }
    expect(BASIS).toHaveLength(SLOTS);
  });

  it("spreads the 96 coded bits over 12 pieces, each once", () => {
    const seen = new Set<number>();
    for (let piece = 0; piece < 12; piece++) {
      for (let j = 0; j < SLOTS; j++) seen.add(slotBit(piece, j));
    }
    expect(seen.size).toBe(CODED_BITS);
    expect(slotBit(12, 3)).toBe(slotBit(0, 3));
  });

  it("derives secret signs per video and piece", () => {
    const a = pieceSigns(key, media, 4);
    expect(a.every((s) => s === 1 || s === -1)).toBe(true);
    expect(pieceSigns(key, media, 4)).toEqual(a);
    const others = [
      pieceSigns(key, media, 5),
      pieceSigns(key, "22222222-2222-2222-2222-222222222222", 4),
      pieceSigns(markKey(Buffer.alloc(32, 8)), media, 4),
    ];
    // Over a few pieces, different inputs give different signs.
    expect(others.some((s) => s.join() !== a.join())).toBe(true);
  });

  it("scales a piece's sum to MARK_PEAK at its strongest grid cell", () => {
    const chips = pieceChips(
      pieceSigns(key, media, 0),
      encodePayload("AB12CD"),
      0,
    );
    const amp = chipAmplitude(chips);
    let peak = 0;
    for (let gy = 0; gy < GRID_HEIGHT; gy++) {
      for (let gx = 0; gx < GRID_WIDTH; gx++) {
        let sum = 0;
        for (let j = 0; j < SLOTS; j++) {
          sum +=
            chips[j] *
            basisAt(j, (gx + 0.5) / GRID_WIDTH, (gy + 0.5) / GRID_HEIGHT);
        }
        peak = Math.max(peak, Math.abs(sum * amp));
      }
    }
    expect(peak).toBeCloseTo(MARK_PEAK, 9);
  });
});

describe("timing", () => {
  it("fades in and out over a second", () => {
    expect(envelope(10, 10, 14)).toBe(0);
    expect(envelope(10.5, 10, 14)).toBeCloseTo(0.5, 9);
    expect(envelope(12, 10, 14)).toBe(1);
    expect(envelope(13.5, 10, 14)).toBeCloseTo(0.5, 9);
    expect(envelope(14, 10, 14)).toBe(0);
    expect(envelope(9, 10, 14)).toBe(0);
    // A short last piece fades over half its length.
    expect(envelope(10.5, 10, 11)).toBe(1);
  });

  it("places stored pieces on the stored timeline", () => {
    expect(markWindows(1.4, [4, 4, 4, 2.5], 1, 3)).toEqual([
      { piece: 1, start: 5.4, end: 9.4 },
      { piece: 2, start: 9.4, end: 13.4 },
      { piece: 3, start: 13.4, end: 15.9 },
    ]);
    expect(markWindows(0, [4, 4], 1, 5)).toEqual([
      { piece: 1, start: 4, end: 8 },
    ]);
  });

  it("weights dark and blown-out regions less", () => {
    expect(lumaWeight(0)).toBe(0.5);
    expect(lumaWeight(16)).toBe(0.5);
    expect(lumaWeight(64)).toBe(1);
    expect(lumaWeight(200)).toBe(1);
    expect(lumaWeight(255)).toBe(0);
  });
});

describe("markFilter", () => {
  const windows = markWindows(1.4, [4, 4, 4], 0, 1);
  const filter = markFilter({
    key,
    mediaId: media,
    code: "AB12CD",
    windows,
    width: 1280,
    height: 720,
  });

  it("adds a small grid's pattern to the luma only", () => {
    expect(filter.startsWith("split[fm_a][fm_b];")).toBe(true);
    expect(filter).toContain(`scale=${GRID_WIDTH}:${GRID_HEIGHT}:flags=area`);
    expect(filter).toContain("cb=32768:cr=32768");
    expect(filter).toContain("scale=1280:720:flags=bilinear");
    expect(filter.endsWith("[fm_a][fm_p]blend=all_mode=grainmerge")).toBe(true);
  });

  it("has one fading term per piece, timed on the stored timeline", () => {
    expect(filter.match(/clip\(min\(T-/g)).toHaveLength(2);
    expect(filter).toContain("min(T-1.4,5.4-T)");
    expect(filter).toContain("min(T-5.4,9.4-T)");
  });

  it("depends on the code", () => {
    const other = markFilter({
      key,
      mediaId: media,
      code: "AB12CE",
      windows,
      width: 1280,
      height: 720,
    });
    expect(other).not.toBe(filter);
  });

  it("has only arithmetic inside the quoted expression", () => {
    const inner = filter.slice(filter.indexOf("lum='") + 5);
    expect(inner.slice(0, inner.indexOf("'"))).toMatch(/^[\w+\-*/().,]+$/);
  });

  it("rejects a bad code", () => {
    expect(() =>
      markFilter({
        key,
        mediaId: media,
        code: "bad",
        windows,
        width: 1,
        height: 1,
      }),
    ).toThrow();
  });
});
