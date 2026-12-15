import path from "node:path";

import { describe, expect, it } from "vitest";

import { uploadPath } from "@/lib/storage";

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
