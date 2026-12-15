import { afterEach, describe, expect, it, vi } from "vitest";

import {
  defaultQuality,
  pieceAt,
  pieceStarts,
  Slots,
  WindowLimiter,
} from "./play-plan";

describe("pieceStarts / pieceAt", () => {
  const starts = pieceStarts([4.067, 4, 4, 2.5]);

  it("adds up the piece lengths", () => {
    expect(starts).toEqual([0, 4.067, 8.067, 12.067]);
  });

  it("finds the piece holding a moment", () => {
    expect(pieceAt(starts, 0)).toBe(0);
    expect(pieceAt(starts, 4.066)).toBe(0);
    expect(pieceAt(starts, 4.067)).toBe(1);
    expect(pieceAt(starts, 13)).toBe(3);
    expect(pieceAt(starts, 999)).toBe(3);
    expect(pieceAt(starts, -1)).toBe(0);
    expect(pieceAt([], 3)).toBe(-1);
  });
});

describe("defaultQuality", () => {
  it("prefers 720p, else the largest there is", () => {
    expect(defaultQuality([480, 720, 1080])).toBe(720);
    expect(defaultQuality([480])).toBe(480);
    expect(defaultQuality([360])).toBe(360);
  });
});

describe("WindowLimiter", () => {
  it("allows `limit` per window per key", () => {
    const limiter = new WindowLimiter(3, 60_000);
    expect([0, 1, 2, 3].map((t) => limiter.take("a", t))).toEqual([
      true,
      true,
      true,
      false,
    ]);
    expect(limiter.take("b", 4)).toBe(true);
    // A minute later the window is empty again.
    expect(
      [70_000, 70_001, 70_002, 70_003].map((t) => limiter.take("a", t)),
    ).toEqual([true, true, true, false]);
  });
});

describe("Slots", () => {
  afterEach(() => vi.useRealTimers());

  it("runs `size` at once and hands slots on in order", async () => {
    const slots = new Slots(2);
    const a = await slots.acquire(1000);
    const b = await slots.acquire(1000);
    const order: string[] = [];
    const c = slots.acquire(1000).then((release) => {
      order.push("c");
      return release;
    });
    const d = slots.acquire(1000).then((release) => {
      order.push("d");
      return release;
    });
    expect(slots.queued).toBe(2);
    a();
    a(); // releasing twice frees one slot only
    (await c)();
    b();
    (await d)();
    expect(order).toEqual(["c", "d"]);
    expect(slots.active).toBe(0);
  });

  it("gives up after the timeout", async () => {
    vi.useFakeTimers();
    const slots = new Slots(1);
    await slots.acquire(1000);
    const waiting = slots.acquire(500);
    vi.advanceTimersByTime(501);
    await expect(waiting).rejects.toThrow("busy");
    expect(slots.queued).toBe(0);
  });
});
