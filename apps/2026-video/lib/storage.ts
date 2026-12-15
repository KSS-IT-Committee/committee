import "server-only";

import { mkdir, readdir, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";

/**
 * Video files on disk, under VIDEO_STORAGE_DIR (a host folder the deploy
 * mounts into the app and, later, the worker container):
 *
 *   uploads/<video id>.part   an upload still arriving, or waiting for the
 *                             worker; deleted once converted
 *
 * Uploads are off when VIDEO_STORAGE_DIR is unset, and always off in PR
 * previews, so a preview never touches real storage.
 */

export type StorageState =
  { enabled: true; dir: string } | { enabled: false; reason: string };

export function storageState(): StorageState {
  if (process.env.IS_PR_PREVIEW === "true") {
    return {
      enabled: false,
      reason: "プレビュー環境ではアップロードできません",
    };
  }
  const dir = process.env.VIDEO_STORAGE_DIR;
  if (!dir) {
    return {
      enabled: false,
      reason:
        "保存先（VIDEO_STORAGE_DIR）が設定されていないため、まだアップロードできません",
    };
  }
  return { enabled: true, dir: path.resolve(dir) };
}

function uploadsDir(dir: string): string {
  return path.join(dir, "uploads");
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/**
 * Path of a video's upload file. Callers pass ids read back from the
 * database, but this still refuses anything that isn't a UUID or would land
 * outside the uploads folder.
 */
export function uploadPath(dir: string, id: string): string {
  if (!UUID.test(id)) throw new Error("bad video id");
  const folder = path.resolve(uploadsDir(dir));
  const file = path.resolve(folder, `${id}.part`);
  if (!file.startsWith(folder + path.sep)) throw new Error("bad video id");
  return file;
}

export async function ensureUploadsDir(dir: string): Promise<void> {
  await mkdir(uploadsDir(dir), { recursive: true, mode: 0o700 });
}

/** Free bytes on the storage disk, for an unprivileged writer. */
export async function freeDiskBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return stats.bavail * stats.bsize;
}

/** Every upload file with its video id and last change, for cleanups. */
export async function listUploadFiles(
  dir: string,
): Promise<{ id: string; modifiedMs: number }[]> {
  const folder = uploadsDir(dir);
  let names: string[];
  try {
    names = await readdir(folder);
  } catch {
    return [];
  }
  const files: { id: string; modifiedMs: number }[] = [];
  for (const name of names) {
    const id = name.endsWith(".part") ? name.slice(0, -".part".length) : "";
    if (!UUID.test(id)) continue;
    try {
      const info = await stat(path.join(folder, name));
      files.push({ id, modifiedMs: info.mtimeMs });
    } catch {
      // Removed meanwhile.
    }
  }
  return files;
}

/** Remove everything stored for a video; missing files are fine. */
export async function removeVideoFiles(dir: string, id: string): Promise<void> {
  await rm(uploadPath(dir, id), { force: true });
}
