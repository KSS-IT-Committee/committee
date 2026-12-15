import { randomBytes } from "node:crypto";

import { describe, expect, it } from "vitest";

import {
  decryptBlob,
  decryptSegment,
  deriveKey,
  encryptBlob,
  encryptSegment,
  newDataKey,
  parseMasterKey,
  SEGMENT_OVERHEAD_BYTES,
  segmentAad,
  unwrapDataKey,
  wrapDataKey,
} from "@/lib/video-crypto";

const ID = "6e3af337-5fda-439b-8d9e-58e67118801d";
const OTHER = "88f0af97-bda7-4c10-ac3a-0545c2b242ed";

describe("parseMasterKey", () => {
  it("accepts base64 of exactly 32 bytes, with or without padding", () => {
    const key = randomBytes(32);
    const text = key.toString("base64");
    expect(parseMasterKey(text).equals(key)).toBe(true);
    expect(parseMasterKey(` ${text.replace(/=$/, "")}\n`).equals(key)).toBe(
      true,
    );
  });

  it("refuses a missing, short, long or garbled key", () => {
    for (const bad of [
      undefined,
      "",
      randomBytes(16).toString("base64"),
      randomBytes(33).toString("base64"),
      "!".repeat(43) + "=",
    ]) {
      expect(() => parseMasterKey(bad)).toThrow(/VIDEO_MASTER_KEY/);
    }
  });
});

describe("data keys", () => {
  const master = randomBytes(32);

  it("wrap and unwrap round-trip", () => {
    const key = newDataKey();
    const wrapped = wrapDataKey(master, ID, key);
    expect(unwrapDataKey(master, ID, wrapped).equals(key)).toBe(true);
  });

  it("a wrapped key only opens for its own video and master key", () => {
    const wrapped = wrapDataKey(master, ID, newDataKey());
    expect(() => unwrapDataKey(master, OTHER, wrapped)).toThrow();
    expect(() => unwrapDataKey(randomBytes(32), ID, wrapped)).toThrow();
  });
});

describe("segments", () => {
  const key = newDataKey();
  const plain = randomBytes(5000);

  it("round-trip and add a fixed overhead", () => {
    const sealed = encryptSegment(key, segmentAad(ID, 720, 3), plain);
    expect(sealed.length).toBe(plain.length + SEGMENT_OVERHEAD_BYTES);
    expect(
      decryptSegment(key, segmentAad(ID, 720, 3), sealed).equals(plain),
    ).toBe(true);
  });

  it("use a fresh nonce every time", () => {
    const aad = segmentAad(ID, 720, 0);
    expect(
      encryptSegment(key, aad, plain).equals(encryptSegment(key, aad, plain)),
    ).toBe(false);
  });

  it("fail when moved to another video, size or position", () => {
    const sealed = encryptSegment(key, segmentAad(ID, 720, 3), plain);
    for (const aad of [
      segmentAad(OTHER, 720, 3),
      segmentAad(ID, 1080, 3),
      segmentAad(ID, 720, 4),
    ]) {
      expect(() => decryptSegment(key, aad, sealed)).toThrow();
    }
  });

  it("fail when any byte is changed or the data is cut", () => {
    const aad = segmentAad(ID, 480, 0);
    const sealed = encryptSegment(key, aad, plain);
    for (const at of [0, 20, sealed.length - 1]) {
      const tampered = Buffer.from(sealed);
      tampered[at] ^= 1;
      expect(() => decryptSegment(key, aad, tampered)).toThrow();
    }
    expect(() => decryptSegment(key, aad, sealed.subarray(0, 10))).toThrow();
  });
});

describe("derived keys and blobs", () => {
  const master = randomBytes(32);
  it("derive a different key per purpose", () => {
    expect(deriveKey(master, "a")).toHaveLength(32);
    expect(deriveKey(master, "a")).toEqual(deriveKey(master, "a"));
    expect(deriveKey(master, "a")).not.toEqual(deriveKey(master, "b"));
  });
  it("open only with the same key and additional data", () => {
    const key = deriveKey(master, "cache");
    const sealed = encryptBlob(key, "x", Buffer.from("hello"));
    expect(decryptBlob(key, "x", sealed).toString()).toBe("hello");
    expect(() => decryptBlob(key, "y", sealed)).toThrow();
    expect(() =>
      decryptBlob(deriveKey(master, "other"), "x", sealed),
    ).toThrow();
  });
});
