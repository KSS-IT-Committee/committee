/**
 * The worker's housekeeping, every few minutes (docs/design.md, "Watching"):
 *
 * - the viewing log and playbacks older than 30 days are deleted;
 * - the per-viewer cache is kept under its budget (25 GB), least recently
 *   watched pieces first (the app touches a piece's mtime on every hit);
 * - cached pieces of videos that are gone, and stray temp files, go too.
 *
 * Only `chooseEvictions` decides anything; it is pure and unit-tested.
 */

import { readdir, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { Sql } from "postgres";

import { cacheRoot, isVideoId } from "../lib/video-layout.ts";

export const LOG_DAYS = 30;
export const DEFAULT_CACHE_BYTES = 25_000_000_000;
/** Evicting stops once the cache is this far under budget. */
const EVICT_TO = 0.9;
const TEMP_GRACE_MS = 60 * 60 * 1000;

export type CacheFile = { file: string; bytes: number; usedMs: number };

/**
 * Which files to delete so the cache fits `budget`: nothing while it does,
 * else least recently used first until it is under 90% of it.
 */
export function chooseEvictions(files: CacheFile[], budget: number): string[] {
  let total = files.reduce((sum, f) => sum + f.bytes, 0);
  if (total <= budget) return [];
  const target = budget * EVICT_TO;
  const out: string[] = [];
  for (const f of [...files].sort((a, b) => a.usedMs - b.usedMs)) {
    if (total <= target) break;
    out.push(f.file);
    total -= f.bytes;
  }
  return out;
}

async function list(dir: string): Promise<string[]> {
  try {
    return await readdir(dir);
  } catch {
    return [];
  }
}

export async function purgeLogs(
  sql: Sql,
): Promise<{ logs: number; playbacks: number }> {
  const logs = await sql`
    delete from piece_fetches
    where created_at < now() - make_interval(days => ${LOG_DAYS})`;
  const playbacks = await sql`
    delete from playback_sessions
    where created_at < now() - make_interval(days => ${LOG_DAYS})`;
  return { logs: logs.count, playbacks: playbacks.count };
}

export async function tidyCache(
  sql: Sql,
  storage: string,
  budget: number,
): Promise<{ files: number; bytes: number; evicted: number; dropped: number }> {
  const root = cacheRoot(storage);
  const ids = (await list(root)).filter(isVideoId);
  const live = new Set(
    ids.length === 0
      ? []
      : (
          await sql<{ id: string }[]>`
            select id from videos where status = 'ready' and id in ${sql(ids)}`
        ).map((row) => row.id),
  );
  let dropped = 0;
  const files: CacheFile[] = [];
  const now = Date.now();
  for (const id of ids) {
    const videoDir = path.join(root, id);
    if (!live.has(id)) {
      await rm(videoDir, { recursive: true, force: true });
      dropped += 1;
      continue;
    }
    for (const viewer of await list(videoDir)) {
      const viewerDir = path.join(videoDir, viewer);
      for (const name of await list(viewerDir)) {
        const file = path.join(viewerDir, name);
        let info;
        try {
          info = await stat(file);
        } catch {
          continue;
        }
        if (name.endsWith(".tmp")) {
          if (now - info.mtimeMs > TEMP_GRACE_MS)
            await rm(file, { force: true });
          continue;
        }
        files.push({ file, bytes: info.size, usedMs: info.mtimeMs });
      }
    }
  }
  const evict = chooseEvictions(files, budget);
  for (const file of evict) await rm(file, { force: true });
  return {
    files: files.length,
    bytes: files.reduce((sum, f) => sum + f.bytes, 0),
    evicted: evict.length,
    dropped,
  };
}
