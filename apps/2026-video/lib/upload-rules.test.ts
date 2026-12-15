import { describe, expect, it } from "vitest";

import { GIB } from "@/lib/admin-input";
import {
  chunkProblem,
  cleanOriginalName,
  MIN_FREE_DISK_BYTES,
  parseLabelIds,
  parseTitle,
  parseUploadSize,
  PENDING_UPLOAD_BUDGET_BYTES,
  UPLOAD_CHUNK_BYTES,
  uploadRefusal,
} from "@/lib/upload-rules";

describe("parseTitle", () => {
  it("trims and collapses whitespace", () => {
    expect(parseTitle("  本番 カメラ\n2日目 ")).toEqual({
      ok: true,
      value: "本番 カメラ 2日目",
    });
  });

  it("rejects empty, non-string and too long titles", () => {
    expect(parseTitle(" ").ok).toBe(false);
    expect(parseTitle(3).ok).toBe(false);
    expect(parseTitle("あ".repeat(200)).ok).toBe(true);
    expect(parseTitle("あ".repeat(201)).ok).toBe(false);
  });
});

describe("cleanOriginalName", () => {
  it("drops control characters and cuts to 255", () => {
    expect(cleanOriginalName("a\u0000b\nc.mp4")).toBe("abc.mp4");
    expect(cleanOriginalName("x".repeat(300))).toHaveLength(255);
  });

  it("falls back when empty", () => {
    expect(cleanOriginalName("")).toBe("(名前なし)");
    expect(cleanOriginalName(undefined)).toBe("(名前なし)");
  });
});

describe("parseLabelIds", () => {
  it("accepts positive integers and de-duplicates", () => {
    expect(parseLabelIds([3, 1, 3])).toEqual({ ok: true, value: [3, 1] });
    expect(parseLabelIds([])).toEqual({ ok: true, value: [] });
  });

  it("rejects anything else", () => {
    for (const value of [null, "1", [0], [1.5], ["1"], [2 ** 31]]) {
      expect(parseLabelIds(value).ok).toBe(false);
    }
  });
});

describe("parseUploadSize", () => {
  it("accepts 1 byte up to the pending budget", () => {
    expect(parseUploadSize(1).ok).toBe(true);
    expect(parseUploadSize(PENDING_UPLOAD_BUDGET_BYTES).ok).toBe(true);
  });

  it("rejects empty, fractional and too large files", () => {
    for (const value of [0, -1, 1.5, "10", PENDING_UPLOAD_BUDGET_BYTES + 1]) {
      expect(parseUploadSize(value).ok).toBe(false);
    }
  });
});

describe("uploadRefusal", () => {
  const roomy = {
    size: 2 * GIB,
    quotaBytes: 10 * GIB,
    usedBytes: 0,
    pendingBytes: 0,
    incomingBytes: 0,
    freeDiskBytes: 100 * GIB,
  };

  it("allows an upload that fits everywhere", () => {
    expect(uploadRefusal(roomy)).toBeNull();
  });

  it("refuses past the uploader's quota, exactly at it is fine", () => {
    expect(uploadRefusal({ ...roomy, usedBytes: 8 * GIB })).toBeNull();
    expect(uploadRefusal({ ...roomy, usedBytes: 8 * GIB + 1 })).toMatch(
      /容量が足りません/,
    );
  });

  it("refuses past the pending budget", () => {
    expect(
      uploadRefusal({
        ...roomy,
        pendingBytes: PENDING_UPLOAD_BUDGET_BYTES - GIB,
      }),
    ).toMatch(/変換待ち/);
  });

  it("refuses when the disk would drop under the minimum, counting uploads still arriving", () => {
    const edge = MIN_FREE_DISK_BYTES + 2 * GIB;
    expect(uploadRefusal({ ...roomy, freeDiskBytes: edge })).toBeNull();
    expect(
      uploadRefusal({ ...roomy, freeDiskBytes: edge, incomingBytes: 1 }),
    ).toMatch(/ディスク/);
  });
});

describe("chunkProblem", () => {
  const total = 2 * UPLOAD_CHUNK_BYTES + 100;

  it("accepts full chunks in order and a short last one", () => {
    expect(
      chunkProblem({
        offset: 0,
        length: UPLOAD_CHUNK_BYTES,
        receivedBytes: 0,
        uploadBytes: total,
      }),
    ).toBeNull();
    expect(
      chunkProblem({
        offset: 2 * UPLOAD_CHUNK_BYTES,
        length: 100,
        receivedBytes: 2 * UPLOAD_CHUNK_BYTES,
        uploadBytes: total,
      }),
    ).toBeNull();
  });

  it("rejects a chunk that doesn't start where the last ended", () => {
    expect(
      chunkProblem({
        offset: 0,
        length: UPLOAD_CHUNK_BYTES,
        receivedBytes: UPLOAD_CHUNK_BYTES,
        uploadBytes: total,
      }),
    ).toBe("offset");
  });

  it("rejects empty, oversize, overrunning and short middle chunks", () => {
    const base = { offset: 0, receivedBytes: 0, uploadBytes: total };
    expect(chunkProblem({ ...base, length: 0 })).toBe("length");
    expect(chunkProblem({ ...base, length: UPLOAD_CHUNK_BYTES + 1 })).toBe(
      "length",
    );
    expect(chunkProblem({ ...base, length: 100 })).toBe("length");
    expect(
      chunkProblem({
        offset: 2 * UPLOAD_CHUNK_BYTES,
        length: 101,
        receivedBytes: 2 * UPLOAD_CHUNK_BYTES,
        uploadBytes: total,
      }),
    ).toBe("length");
  });
});
