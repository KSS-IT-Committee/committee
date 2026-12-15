import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  cachePiecePath,
  cacheVideoPath,
  idFromEntry,
  partialVideoPath,
  segmentName,
  uploadPath,
  videoPath,
  workPath,
} from "@/lib/video-layout";

const ID = "6e3af337-5fda-439b-8d9e-58e67118801d";

describe("video paths", () => {
  it("place each kind of file in its folder", () => {
    expect(uploadPath("/s", ID)).toBe(`/s/uploads/${ID}.part`);
    expect(videoPath("/s", ID)).toBe(`/s/videos/${ID}`);
    expect(partialVideoPath("/s", ID)).toBe(`/s/videos/.${ID}.partial`);
    expect(workPath("/s", ID)).toBe(`/s/work/${ID}`);
    expect(segmentName(720, 7)).toBe(path.join("720", "00007.seg"));
  });

  it("refuse ids that aren't lowercase UUIDs", () => {
    for (const bad of ["", "..", `../${ID}`, ID.toUpperCase(), `${ID}/x`]) {
      expect(() => videoPath("/s", bad)).toThrow("bad video id");
      expect(() => uploadPath("/s", bad)).toThrow("bad video id");
    }
  });

  it("refuse bad piece numbers", () => {
    expect(() => segmentName(0, 0)).toThrow();
    expect(() => segmentName(720, -1)).toThrow();
    expect(() => segmentName(720, 1.5)).toThrow();
  });
});

describe("idFromEntry", () => {
  it("reads the id from uploads, folders and partial output", () => {
    expect(idFromEntry(`${ID}.part`)).toBe(ID);
    expect(idFromEntry(ID)).toBe(ID);
    expect(idFromEntry(`.${ID}.partial`)).toBe(ID);
  });

  it("ignores anything else", () => {
    for (const name of ["notes.txt", `${ID}.tmp`, ".partial", "x.part"]) {
      expect(idFromEntry(name)).toBeNull();
    }
  });
});

describe("cache paths", () => {
  const viewer = "0123456789abcdef0123456789abcdef";
  it("keep pieces under cache/<video>/<viewer>/", () => {
    expect(cachePiecePath("/s", ID, viewer, 720, 3, "fast")).toBe(
      `/s/cache/${ID}/${viewer}/720-3-fast.c`,
    );
    expect(cacheVideoPath("/s", ID)).toBe(`/s/cache/${ID}`);
  });
  it("refuse anything that isn't a viewer key, size, index or mode", () => {
    expect(() => cachePiecePath("/s", ID, "../x", 720, 3, "fast")).toThrow();
    expect(() => cachePiecePath("/s", ID, viewer, 0, 3, "fast")).toThrow();
    expect(() => cachePiecePath("/s", ID, viewer, 720, -1, "fast")).toThrow();
    expect(() =>
      cachePiecePath("/s", ID, viewer, 720, 3, "x" as "fast"),
    ).toThrow();
    expect(() => cacheVideoPath("/s", "../etc")).toThrow();
  });
});
