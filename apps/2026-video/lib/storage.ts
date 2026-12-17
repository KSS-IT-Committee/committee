import "server-only";

import { mkdir, readdir, rm, stat, statfs } from "node:fs/promises";
import path from "node:path";

import {
  cacheVideoPath,
  forensicDir,
  forensicPath,
  idFromEntry,
  partialVideoPath,
  uploadPath,
  uploadsDir,
  videoPath,
  videosDir,
} from "@/lib/video-layout";

export { forensicPath, uploadPath };

/**
 * Video files on disk, under VIDEO_STORAGE_DIR (a host folder the deploy
 * mounts into the app and the conversion worker). The layout is in
 * lib/video-layout.ts.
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

export async function ensureUploadsDir(dir: string): Promise<void> {
  await mkdir(uploadsDir(dir), { recursive: true, mode: 0o700 });
}

/** forensic/: leaked copies sent for checking, private to the app user. */
export async function ensureForensicDir(dir: string): Promise<void> {
  await mkdir(forensicDir(dir), { recursive: true, mode: 0o700 });
}

/** Free bytes on the storage disk, for an unprivileged writer. */
export async function freeDiskBytes(dir: string): Promise<number> {
  const stats = await statfs(dir);
  return stats.bavail * stats.bsize;
}

export type StoredEntry = {
  id: string;
  kind: "upload" | "video";
  modifiedMs: number;
};

/**
 * Every upload file and converted-video folder with its video id and last
 * change, for cleanups. The worker's own partial output and scratch space
 * are left out: the worker cleans those itself.
 */
export async function listStoredEntries(dir: string): Promise<StoredEntry[]> {
  const entries: StoredEntry[] = [];
  for (const [kind, folder] of [
    ["upload", uploadsDir(dir)],
    ["video", videosDir(dir)],
  ] as const) {
    let names: string[];
    try {
      names = await readdir(folder);
    } catch {
      continue;
    }
    for (const name of names) {
      if (name.startsWith(".")) continue;
      const id = idFromEntry(name);
      if (!id || (kind === "upload") !== name.endsWith(".part")) continue;
      try {
        const info = await stat(path.join(folder, name));
        entries.push({ id, kind, modifiedMs: info.mtimeMs });
      } catch {
        // Removed meanwhile.
      }
    }
  }
  return entries;
}

export async function removeUploadFile(dir: string, id: string): Promise<void> {
  await rm(uploadPath(dir, id), { force: true });
}

export async function removeConvertedFiles(
  dir: string,
  id: string,
): Promise<void> {
  await rm(videoPath(dir, id), { recursive: true, force: true });
  await rm(partialVideoPath(dir, id), { recursive: true, force: true });
  await rm(cacheVideoPath(dir, id), { recursive: true, force: true });
}

/** Remove everything stored for a video; missing files are fine. */
export async function removeVideoFiles(dir: string, id: string): Promise<void> {
  await removeUploadFile(dir, id);
  await removeConvertedFiles(dir, id);
}

/** Remove a video's (or clip's) per-viewer cache only; missing is fine. */
export async function removeCachedPieces(
  dir: string,
  id: string,
): Promise<void> {
  await rm(cacheVideoPath(dir, id), { recursive: true, force: true });
}
