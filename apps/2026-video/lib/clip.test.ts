import { describe, expect, it } from "vitest";

import {
  checkClipRange,
  clipLength,
  clipPieces,
  formatTimecode,
  keepIfUnchanged,
  parseTimecode,
  wholePieces,
} from "./clip.ts";

describe("parseTimecode", () => {
  it("reads seconds, m:ss and h:mm:ss, with fractions", () => {
    expect(parseTimecode("90")).toBe(90);
    expect(parseTimecode("7.5")).toBe(7.5);
    expect(parseTimecode("1:30")).toBe(90);
    expect(parseTimecode(" 0:19.2 ")).toBe(19.2);
    expect(parseTimecode("1:02:03")).toBe(3723);
    expect(parseTimecode("1:02:03.25")).toBe(3723.25);
    expect(parseTimecode("100:00")).toBe(6000);
  });

  it("rejects anything else", () => {
    for (const bad of ["", "abc", "1:60", "1:60:00", "-3", "1::2", "1.2.3"]) {
      expect(parseTimecode(bad)).toBeNull();
    }
    expect(parseTimecode(null)).toBeNull();
    expect(parseTimecode(12)).toBeNull();
  });
});

describe("formatTimecode", () => {
  it("writes m:ss or h:mm:ss with the fraction when there is one", () => {
    expect(formatTimecode(7.5)).toBe("0:07.5");
    expect(formatTimecode(90)).toBe("1:30");
    expect(formatTimecode(3723.04)).toBe("1:02:03.04");
    expect(formatTimecode(27.25)).toBe("0:27.25");
    expect(formatTimecode(12.3456)).toBe("0:12.346");
    for (const t of [19.2, 27.25, 0.001, 3599.999]) {
      expect(parseTimecode(formatTimecode(t))).toBe(t);
    }
  });
});

describe("checkClipRange", () => {
  const problem = (start: number | null, end: number | null, d: number) => {
    const range = checkClipRange(start, end, d);
    return range.ok ? null : range.message;
  };

  it("accepts a range inside the video at least a second long", () => {
    expect(checkClipRange(7.5, 19.2, 30)).toEqual({
      ok: true,
      start: 7.5,
      end: 19.2,
    });
    expect(problem(0, 30, 30)).toBeNull();
    // A whole second at millisecond boundaries (0.001 + 1 isn't exact).
    expect(problem(0.001, 1.001, 30)).toBeNull();
    expect(problem(28.999, 29.999, 30)).toBeNull();
    expect(problem(29, 30, 30)).toBeNull();
  });

  it("caps the end to the length, and checks the length after that", () => {
    // The form shows 10.0004 s as 0:10; 0:10.001 is still "the end".
    expect(checkClipRange(5, 10.001, 10.0004)).toEqual({
      ok: true,
      start: 5,
      end: 10.0004,
    });
    // 29.001–30.001 of a 30.0004 s video would be 0.999 s once capped.
    expect(problem(29.001, 30.001, 30.0004)).toMatch("1 秒");
    expect(problem(29.0004, 30.001, 30.0004)).toBeNull();
  });

  it("explains what is wrong", () => {
    expect(problem(null, 5, 30)).toMatch("開始");
    expect(problem(1, null, 30)).toMatch("終了");
    expect(problem(-1, 5, 30)).toMatch("0:00");
    expect(problem(10, 31, 30)).toMatch("長さ");
    expect(problem(10, 30.002, 30)).toMatch("長さ");
    expect(problem(10, 10.5, 30)).toMatch("1 秒");
    expect(problem(10, 10.999, 30)).toMatch("1 秒");
    expect(problem(12, 10, 30)).toMatch("1 秒");
  });
});

describe("keepIfUnchanged", () => {
  it("keeps the stored time when the form sent back what it showed", () => {
    const stored = 10.0004; // shown, and sent back, as 0:10
    expect(keepIfUnchanged(parseTimecode(formatTimecode(stored)), stored)).toBe(
      stored,
    );
    expect(keepIfUnchanged(10.0006, 10.0004)).toBe(10.0006); // 10.001 ≠ 10.000
    expect(keepIfUnchanged(9.5, 10.0004)).toBe(9.5);
    expect(keepIfUnchanged(null, 10)).toBeNull();
    expect(keepIfUnchanged(10, null)).toBe(10);
  });
});

describe("clipPieces", () => {
  // Pieces of a 30 s video: 0–4.08, 4.08–8.08, … like the segment muxer.
  const starts = [0, 4.08, 8.08, 12.08, 16.08, 20.08, 24.08, 28.08];
  const seconds = [4.08, 4, 4, 4, 4, 4, 4, 1.92];

  it("cuts the first and last piece and keeps the middle ones whole", () => {
    const pieces = clipPieces(starts, seconds, 7.5, 19.2);
    expect(pieces.map((p) => [p.from, p.to])).toEqual([
      [1, 1],
      [2, 2],
      [3, 3],
      [4, 4],
    ]);
    expect(pieces[0]).toMatchObject({ start: 0, cutFrom: 7.5, cutTo: null });
    expect(pieces[0].seconds).toBeCloseTo(0.58);
    expect(pieces[1]).toMatchObject({ start: 0.58, seconds: 4, cutFrom: null });
    expect(pieces[3]).toMatchObject({ cutFrom: null, cutTo: 19.2 });
    // The pieces tile the clip exactly.
    const end = pieces.at(-1)!.start + pieces.at(-1)!.seconds;
    expect(end).toBeCloseTo(11.7);
    for (let i = 1; i < pieces.length; i++) {
      expect(pieces[i].start).toBeCloseTo(
        pieces[i - 1].start + pieces[i - 1].seconds,
      );
    }
  });

  it("takes both pieces when a cut is close to a boundary", () => {
    const pieces = clipPieces(starts, seconds, 8.0, 15.9);
    expect(pieces[0]).toMatchObject({ from: 1, to: 2, cutFrom: 8 });
    expect(pieces.at(-1)).toMatchObject({ from: 3, to: 4, cutTo: 15.9 });
  });

  it("makes one piece for a short clip, cut at both ends", () => {
    const pieces = clipPieces(starts, seconds, 9, 10.5);
    expect(pieces).toEqual([
      { from: 2, to: 2, start: 0, seconds: 1.5, cutFrom: 9, cutTo: 10.5 },
    ]);
  });

  it("handles the very start and end of the video", () => {
    const pieces = clipPieces(starts, seconds, 0, 30);
    expect(pieces[0]).toMatchObject({ from: 0, cutFrom: 0 });
    expect(pieces.at(-1)).toMatchObject({ to: 7, cutTo: 30 });
    expect(pieces).toHaveLength(8);
  });

  it("leaves a whole video's pieces alone", () => {
    expect(wholePieces([0, 4], [4, 2])).toEqual([
      { from: 0, to: 0, start: 0, seconds: 4, cutFrom: null, cutTo: null },
      { from: 1, to: 1, start: 4, seconds: 2, cutFrom: null, cutTo: null },
    ]);
  });
});

describe("clipLength", () => {
  it("drops the subtraction's float noise", () => {
    expect(clipLength(0.001, 1.001)).toBe(1);
    expect(clipLength(29, 30.0004)).toBe(1.0004);
    expect(clipLength(7.5, 19.2)).toBe(11.7);
  });
});
