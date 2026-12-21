import { describe, expect, it } from "vitest";

import {
  aheadAfterDrop,
  heldAt,
  MIN_AHEAD_SECONDS,
  pickMediaSource,
  unsupportedText,
} from "./media-source";

const MIME = 'video/mp4; codecs="avc1.64002a,mp4a.40.2"';
const source = (supported: boolean) =>
  ({ isTypeSupported: () => supported }) as unknown as typeof MediaSource;

describe("pickMediaSource", () => {
  it("keeps the ordinary one wherever it exists", () => {
    const plain = source(true);
    expect(
      pickMediaSource(
        { MediaSource: plain, ManagedMediaSource: source(true) },
        MIME,
      ),
    ).toEqual({ Source: plain, managed: false });
  });

  it("uses the managed one on an iPhone, which has no other", () => {
    const managed = source(true);
    expect(pickMediaSource({ ManagedMediaSource: managed }, MIME)).toEqual({
      Source: managed,
      managed: true,
    });
  });

  it("finds nothing on an old iPhone or without the codec", () => {
    expect(pickMediaSource({}, MIME)).toBeNull();
    expect(
      pickMediaSource(
        { MediaSource: source(false), ManagedMediaSource: source(false) },
        MIME,
      ),
    ).toBeNull();
  });
});

describe("unsupportedText", () => {
  it("tells an iPhone to update, others to change browser", () => {
    expect(
      unsupportedText(
        "Mozilla/5.0 (iPhone; CPU iPhone OS 16_6 like Mac OS X) AppleWebKit/605.1.15",
      ),
    ).toContain("iOS 17.1");
    expect(unsupportedText("Mozilla/5.0 (X11; Linux x86_64)")).not.toContain(
      "iOS",
    );
  });
});

describe("aheadAfterDrop", () => {
  it("halves down to a floor", () => {
    expect(aheadAfterDrop(30)).toBe(15);
    expect(aheadAfterDrop(15)).toBe(MIN_AHEAD_SECONDS);
    expect(aheadAfterDrop(MIN_AHEAD_SECONDS)).toBe(MIN_AHEAD_SECONDS);
  });
});

describe("heldAt", () => {
  it("checks a piece's middle and end", () => {
    const [middle, end] = heldAt(8, 4, 12);
    expect(middle).toBe(10);
    expect(end).toBeCloseTo(11.9);
  });

  it("stays inside a very short piece", () => {
    for (const start of [0, 80]) {
      for (const at of heldAt(start, 0.08, start + 0.08)) {
        expect(at).toBeGreaterThan(start);
        expect(at).toBeLessThan(start + 0.08);
      }
    }
  });
});
