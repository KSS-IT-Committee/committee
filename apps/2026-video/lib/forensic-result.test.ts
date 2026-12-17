import { describe, expect, it } from "vitest";

import { chanceText, clock } from "./forensic-result";
import { FORENSIC_MAX_BYTES, parseForensicSize } from "./forensic-rules";

describe("chanceText", () => {
  it("reads small chances as powers of ten, never rounding down", () => {
    expect(chanceText(3e-9)).toBe("10^-8 以下");
    expect(chanceText(1e-4)).toBe("10^-4 以下");
    expect(chanceText(0.05)).toBe("5% 以下");
    expect(chanceText(0.022218)).toBe("3% 以下");
    expect(chanceText(0.7)).toBe("—");
    expect(chanceText(0)).toBe("ほぼ 0");
  });

  it("formats times like the rest of the app", () => {
    expect(clock(83)).toBe("1:23");
    expect(clock(3723)).toBe("1:02:03");
  });
});

describe("parseForensicSize", () => {
  it("accepts 1 byte up to the limit", () => {
    expect(parseForensicSize(1)).toEqual({ ok: true, value: 1 });
    expect(parseForensicSize(FORENSIC_MAX_BYTES).ok).toBe(true);
    expect(parseForensicSize(FORENSIC_MAX_BYTES + 1).ok).toBe(false);
    expect(parseForensicSize(0).ok).toBe(false);
    expect(parseForensicSize(1.5).ok).toBe(false);
    expect(parseForensicSize("10").ok).toBe(false);
  });
});
