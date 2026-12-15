import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { listStoredEntries, removeVideoFiles, uploadPath } from "@/lib/storage";

describe("uploadPath", () => {
  const dir = "/srv/video";
  const id = "6e3af337-5fda-439b-8d9e-58e67118801d";

  it("puts a video's upload under uploads/", () => {
    expect(uploadPath(dir, id)).toBe(path.join(dir, "uploads", `${id}.part`));
  });

  it("refuses anything that isn't a lowercase UUID", () => {
    for (const bad of [
      "",
      "../../etc/passwd",
      `${id}/../x`,
      id.toUpperCase(),
      `${id}.part`,
      "------------------------------------",
    ]) {
      expect(() => uploadPath(dir, bad)).toThrow("bad video id");
    }
  });
});

describe("stored files", () => {
  const a = "6e3af337-5fda-439b-8d9e-58e67118801d";
  const b = "88f0af97-bda7-4c10-ac3a-0545c2b242ed";
  let dir = "";

  beforeEach(async () => {
    dir = await mkdtemp(path.join(tmpdir(), "video-storage-"));
    await mkdir(path.join(dir, "uploads"));
    await mkdir(path.join(dir, "videos", a, "480"), { recursive: true });
    await mkdir(path.join(dir, "videos", `.${b}.partial`), { recursive: true });
    await writeFile(path.join(dir, "uploads", `${a}.part`), "x");
    await writeFile(path.join(dir, "uploads", `${b}.part`), "x");
    await writeFile(path.join(dir, "uploads", "notes.txt"), "x");
    await writeFile(path.join(dir, "videos", a, "480", "00000.seg"), "x");
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it("lists uploads and converted folders, not partial output or junk", async () => {
    const entries = await listStoredEntries(dir);
    expect(entries.map((e) => `${e.kind}:${e.id}`).sort()).toEqual(
      [`upload:${a}`, `upload:${b}`, `video:${a}`].sort(),
    );
  });

  it("removes a video's upload, converted folder and partial output", async () => {
    await removeVideoFiles(dir, a);
    await removeVideoFiles(dir, b);
    expect(await readdir(path.join(dir, "uploads"))).toEqual(["notes.txt"]);
    expect(await readdir(path.join(dir, "videos"))).toEqual([]);
  });

  it("is fine with nothing there", async () => {
    await rm(dir, { recursive: true, force: true });
    expect(await listStoredEntries(dir)).toEqual([]);
    await expect(removeVideoFiles(dir, a)).resolves.toBeUndefined();
  });
});
