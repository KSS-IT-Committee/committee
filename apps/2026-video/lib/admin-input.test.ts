import { describe, expect, it } from "vitest";

import {
  formatGib,
  formatSize,
  GIB,
  parseId,
  parseLabelName,
  parseQuotaGib,
  parseUsername,
  parseUsernameList,
} from "@/lib/admin-input";

describe("parseLabelName", () => {
  it("trims and collapses inner whitespace", () => {
    expect(parseLabelName("  カメラ   班 ")).toEqual({
      ok: true,
      value: "カメラ 班",
    });
  });

  it("rejects empty, missing and too long names", () => {
    expect(parseLabelName("   ").ok).toBe(false);
    expect(parseLabelName(null).ok).toBe(false);
    expect(parseLabelName("あ".repeat(64)).ok).toBe(true);
    expect(parseLabelName("あ".repeat(65)).ok).toBe(false);
  });
});

describe("parseId", () => {
  it("accepts positive integers", () => {
    expect(parseId("1")).toBe(1);
    expect(parseId("2147483647")).toBe(2147483647);
  });

  it("rejects everything else", () => {
    for (const value of [
      "0",
      "-1",
      "01",
      "1.5",
      "abc",
      "",
      "2147483648",
      null,
    ]) {
      expect(parseId(value)).toBeNull();
    }
  });
});

describe("parseUsername", () => {
  it("trims", () => {
    expect(parseUsername(" 4D11 ")).toEqual({ ok: true, value: "4D11" });
  });

  it("rejects empty, too long and inner spaces", () => {
    expect(parseUsername("").ok).toBe(false);
    expect(parseUsername("a".repeat(33)).ok).toBe(false);
    expect(parseUsername("4D 11").ok).toBe(false);
  });
});

describe("parseUsernameList", () => {
  it("splits on spaces, newlines and both kinds of comma, de-duplicating", () => {
    expect(parseUsernameList("4D11 4D12\n4D13,4D14、4D15，4D11")).toEqual({
      usernames: ["4D11", "4D12", "4D13", "4D14", "4D15"],
      invalid: [],
    });
  });

  it("returns over-long entries as invalid", () => {
    const long = "x".repeat(33);
    expect(parseUsernameList(`4D11 ${long}`)).toEqual({
      usernames: ["4D11"],
      invalid: [long],
    });
  });

  it("handles empty and missing input", () => {
    expect(parseUsernameList("  \n ")).toEqual({ usernames: [], invalid: [] });
    expect(parseUsernameList(null)).toEqual({ usernames: [], invalid: [] });
  });
});

describe("parseQuotaGib", () => {
  it("converts GiB to bytes", () => {
    expect(parseQuotaGib("10")).toEqual({ ok: true, value: 10 * GIB });
    expect(parseQuotaGib("0")).toEqual({ ok: true, value: 0 });
    expect(parseQuotaGib("2.5")).toEqual({ ok: true, value: 2.5 * GIB });
  });

  it("rejects bad numbers and values over the maximum", () => {
    for (const value of ["", "-1", "abc", "1.234", "1e3", "1001", null]) {
      expect(parseQuotaGib(value).ok).toBe(false);
    }
    expect(parseQuotaGib("1000").ok).toBe(true);
  });
});

describe("formatGib", () => {
  it("shows up to two decimals", () => {
    expect(formatGib(10 * GIB)).toBe("10 GiB");
    expect(formatGib(12.5 * GIB)).toBe("12.5 GiB");
    expect(formatGib(GIB / 3)).toBe("0.33 GiB");
  });
});

describe("formatSize", () => {
  it("uses MiB under a GiB and GiB from there", () => {
    expect(formatSize(20 * 1024 * 1024 + 12345)).toBe("20 MiB");
    expect(formatSize(GIB - 1)).toBe("1024 MiB");
    expect(formatSize(GIB)).toBe("1 GiB");
  });
});
