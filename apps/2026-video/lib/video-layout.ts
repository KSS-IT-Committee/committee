/**
 * Where video files live under VIDEO_STORAGE_DIR. Shared by the Next app and
 * the conversion worker (worker/), so it imports nothing but Node built-ins
 * and uses no `@/` alias or `server-only`.
 *
 *   uploads/<id>.part             an upload arriving, or waiting for the worker
 *   work/<id>/                    the worker's plaintext scratch space while
 *                                 converting; deleted afterwards
 *   videos/.<id>.partial/         encrypted output being written
 *   videos/<id>/<height>/<n>.seg  the converted video: one AES-256-GCM
 *                                 encrypted MPEG-TS piece per ~4 s
 *
 * Every path is built from a video id checked to be a UUID and then checked to
 * stay inside its folder, so no input can point outside the storage dir.
 */

import path from "node:path";

/**
 * One converted size of a video, as stored in videos.renditions: the pieces'
 * durations in order (piece n is `segmentName(quality, n)`) and the bytes
 * they take on disk, encrypted.
 */
export type StoredRendition = {
  quality: number;
  width: number;
  height: number;
  segmentSeconds: number[];
  bytes: number;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function isVideoId(value: string): boolean {
  return UUID.test(value);
}

function inside(folder: string, name: string): string {
  const base = path.resolve(folder);
  const full = path.resolve(base, name);
  if (!full.startsWith(base + path.sep)) throw new Error("bad video id");
  return full;
}

function checkId(id: string): void {
  if (!UUID.test(id)) throw new Error("bad video id");
}

export function uploadsDir(dir: string): string {
  return path.join(dir, "uploads");
}

export function videosDir(dir: string): string {
  return path.join(dir, "videos");
}

export function workRoot(dir: string): string {
  return path.join(dir, "work");
}

/** A video's upload file. */
export function uploadPath(dir: string, id: string): string {
  checkId(id);
  return inside(uploadsDir(dir), `${id}.part`);
}

/** A converted video's folder. */
export function videoPath(dir: string, id: string): string {
  checkId(id);
  return inside(videosDir(dir), id);
}

/** Where the worker writes encrypted output before it is complete. */
export function partialVideoPath(dir: string, id: string): string {
  checkId(id);
  return inside(videosDir(dir), `.${id}.partial`);
}

/** The worker's plaintext scratch folder for a video. */
export function workPath(dir: string, id: string): string {
  checkId(id);
  return inside(workRoot(dir), id);
}

/** One encrypted piece, relative to a video folder (final or partial). */
export function segmentName(height: number, index: number): string {
  if (!Number.isInteger(height) || height <= 0) throw new Error("bad height");
  if (!Number.isInteger(index) || index < 0) throw new Error("bad index");
  return path.join(String(height), `${String(index).padStart(5, "0")}.seg`);
}

/**
 * The video id an entry of uploads/ or videos/ belongs to, or null for
 * anything else (partial output counts as its video's).
 */
export function idFromEntry(name: string): string | null {
  const id = name.endsWith(".part")
    ? name.slice(0, -".part".length)
    : name.startsWith(".") && name.endsWith(".partial")
      ? name.slice(1, -".partial".length)
      : name;
  return UUID.test(id) ? id : null;
}
