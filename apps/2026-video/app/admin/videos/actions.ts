"use server";

import { randomUUID } from "node:crypto";
import { open } from "node:fs/promises";

import { and, eq, inArray, lt, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";

import { labels, uploaders, videoLabels, videos } from "@/db/schema";
import { getViewer, type Viewer } from "@/lib/access";
import type { ActionState } from "@/lib/action-state";
import { isUuid, pendingUploadBytes, quotaUsedBytes } from "@/lib/admin-data";
import {
  checkClipRange,
  clipLength,
  keepIfUnchanged,
  parseTimecode,
} from "@/lib/clip";
import { endPlaybacksOf } from "@/lib/playback";
import {
  ensureUploadsDir,
  freeDiskBytes,
  listStoredEntries,
  removeCachedPieces,
  removeConvertedFiles,
  removeUploadFile,
  removeVideoFiles,
  storageState,
  uploadPath,
} from "@/lib/storage";
import {
  ABANDONED_UPLOAD_MS,
  cleanOriginalName,
  ORPHAN_FILE_GRACE_MS,
  parseLabelIds,
  parseTitle,
  parseUploadSize,
  UPLOAD_CHUNK_BYTES,
  uploadRefusal,
} from "@/lib/upload-rules";
import { videoDb, type VideoExecutor } from "@/lib/video-db";

/*
 * Uploader-only video management. Like app/admin/actions.ts, every action
 * checks the caller itself: actions can be POSTed directly.
 */

const NOT_ALLOWED = "この操作にはアップローダーの権限が必要です";

// Serialises upload starts, so two at once can't both fit into the same
// remaining quota / pending budget / disk space. Any constant works; it only
// has to be the same everywhere it is taken.
const UPLOAD_START_LOCK = 6_062_026;

async function uploaderOrNull(): Promise<Viewer | null> {
  const viewer = await getViewer();
  return viewer?.isUploader ? viewer : null;
}

function refresh(): void {
  revalidatePath("/admin", "layout");
}

/**
 * Labels that exist among `ids`, locked (FOR KEY SHARE) until the transaction
 * ends so none can be deleted before the caller inserts its video_labels.
 */
async function lockExistingLabels(
  tx: VideoExecutor,
  ids: number[],
): Promise<number[]> {
  if (ids.length === 0) return [];
  const rows = await tx
    .select({ id: labels.id })
    .from(labels)
    .where(inArray(labels.id, ids))
    .for("key share");
  return rows.map((row) => row.id);
}

/**
 * Drop uploads nobody has sent a piece to for a day, so a closed tab doesn't
 * hold quota and pending budget forever.
 */
async function removeAbandonedUploads(dir: string): Promise<void> {
  const cutoff = new Date(Date.now() - ABANDONED_UPLOAD_MS);
  const gone = await videoDb
    .delete(videos)
    .where(and(eq(videos.status, "uploading"), lt(videos.updatedAt, cutoff)))
    .returning({ id: videos.id });
  await Promise.all(gone.map((video) => removeVideoFiles(dir, video.id)));
}

/**
 * Delete stored files nothing needs any more: upload files whose video is
 * gone, converted or failed, and converted folders whose video is gone.
 * Deleting a row and then its files are two steps, so a failed or
 * interrupted removal (or a deletion while storage was switched off) can
 * leave files behind; this finds them later. Young entries are skipped:
 * startUpload creates the file just before its row, and the worker finishes
 * a folder just before marking the video ready.
 */
async function removeOrphanFiles(dir: string): Promise<void> {
  const cutoff = Date.now() - ORPHAN_FILE_GRACE_MS;
  const old = (await listStoredEntries(dir)).filter(
    (entry) => entry.modifiedMs < cutoff,
  );
  if (old.length === 0) return;
  const rows = await videoDb
    .select({ id: videos.id, status: videos.status })
    .from(videos)
    .where(
      inArray(
        videos.id,
        old.map((entry) => entry.id),
      ),
    );
  const status = new Map(rows.map((row) => [row.id, row.status]));
  await Promise.all(
    old.map((entry) => {
      const now = status.get(entry.id);
      if (entry.kind === "video") {
        return now ? null : removeConvertedFiles(dir, entry.id);
      }
      return !now || now === "ready" || now === "failed"
        ? removeUploadFile(dir, entry.id)
        : null;
    }),
  );
}

export type StartUploadInput = {
  title: string;
  labelIds: number[];
  fileName: string;
  size: number;
};

export type StartUploadResult =
  { ok: true; id: string; chunkBytes: number } | { ok: false; message: string };

/**
 * Reserve room for an upload and create its empty file. The browser then
 * sends the file in pieces to /api/uploads/<id>.
 */
export async function startUpload(
  input: StartUploadInput,
): Promise<StartUploadResult> {
  const viewer = await uploaderOrNull();
  if (!viewer) return { ok: false, message: NOT_ALLOWED };
  const storage = storageState();
  if (!storage.enabled) return { ok: false, message: storage.reason };

  const title = parseTitle(input?.title);
  if (!title.ok) return { ok: false, message: title.error };
  const labelIds = parseLabelIds(input?.labelIds);
  if (!labelIds.ok) return { ok: false, message: labelIds.error };
  const size = parseUploadSize(input?.size);
  if (!size.ok) return { ok: false, message: size.error };
  const originalName = cleanOriginalName(input?.fileName);

  await ensureUploadsDir(storage.dir);
  await removeAbandonedUploads(storage.dir);
  await removeOrphanFiles(storage.dir);

  // The file exists before its row, so nobody can see (and delete) the row
  // while the file is still to be created. "wx": never an existing file.
  const id = randomUUID();
  const file = await open(uploadPath(storage.dir, id), "wx", 0o600);
  await file.close();

  let outcome;
  try {
    outcome = await reserveUpload(id, viewer.username, {
      title: title.value,
      labelIds: labelIds.value,
      originalName,
      size: size.value,
      dir: storage.dir,
    });
  } catch (error) {
    await removeVideoFiles(storage.dir, id);
    throw error;
  }
  if (!outcome.ok) {
    await removeVideoFiles(storage.dir, id);
    return outcome;
  }
  refresh();
  return { ok: true, id, chunkBytes: UPLOAD_CHUNK_BYTES };
}

/**
 * Check the uploader's quota, the pending budget and free disk, and insert
 * the video row, all under one lock so two uploads started at once can't
 * both claim the same room.
 */
async function reserveUpload(
  id: string,
  username: string,
  upload: {
    title: string;
    labelIds: number[];
    originalName: string;
    size: number;
    dir: string;
  },
): Promise<{ ok: true } | { ok: false; message: string }> {
  return videoDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${UPLOAD_START_LOCK})`);

    const [uploader] = await tx
      .select({ quotaBytes: uploaders.quotaBytes })
      .from(uploaders)
      .where(eq(uploaders.username, username));
    if (!uploader) return { ok: false as const, message: NOT_ALLOWED };

    const known = await lockExistingLabels(tx, upload.labelIds);
    if (known.length !== upload.labelIds.length) {
      return {
        ok: false as const,
        message:
          "選んだラベルの一部が削除されています。ページを読み込み直してください",
      };
    }

    // In this order: free disk is sampled after the pending totals, so bytes
    // that arrive in between are counted at most twice, never missed.
    const usedBytes = await quotaUsedBytes(username, tx);
    const pending = await pendingUploadBytes(tx);
    const freeBytes = await freeDiskBytes(upload.dir);
    const refusal = uploadRefusal({
      size: upload.size,
      quotaBytes: uploader.quotaBytes,
      usedBytes,
      pendingBytes: pending.pendingBytes,
      incomingBytes: pending.incomingBytes,
      freeDiskBytes: freeBytes,
    });
    if (refusal) return { ok: false as const, message: refusal };

    await tx.insert(videos).values({
      id,
      title: upload.title,
      uploadedBy: username,
      originalName: upload.originalName,
      uploadBytes: upload.size,
    });
    if (upload.labelIds.length > 0) {
      await tx
        .insert(videoLabels)
        .values(upload.labelIds.map((labelId) => ({ videoId: id, labelId })));
    }
    return { ok: true as const };
  });
}

/**
 * Delete a video and its files, whatever state it is in, with its clips
 * (the database cascades). Any uploader may; its size stops counting against
 * its uploader's quota. Open playbacks of it and its clips end as `deleted`;
 * their records stay for the 30 days (docs/design.md, "Logs").
 */
async function removeVideo(id: string): Promise<boolean> {
  const gone = await videoDb.transaction(async (tx) => {
    const [row] = await tx
      .select({ id: videos.id })
      .from(videos)
      .where(eq(videos.id, id))
      .for("update");
    if (!row) return null;
    const clips = await tx
      .select({ id: videos.id })
      .from(videos)
      .where(eq(videos.sourceVideoId, row.id));
    const ids = [row.id, ...clips.map((clip) => clip.id)];
    // Before the delete, which sets their video to null.
    await endPlaybacksOf(tx, ids, "deleted");
    await tx.delete(videos).where(eq(videos.id, row.id));
    return ids;
  });
  if (!gone) return false;
  // Ids read back from the database, not the caller's. If this removal
  // fails (or storage is off), removeOrphanFiles and the worker's cache
  // trim delete the files later.
  const storage = storageState();
  if (storage.enabled) {
    await Promise.all(
      gone.map((video) => removeVideoFiles(storage.dir, video)),
    );
  }
  return true;
}

/** Cancel an upload from the upload page (by id, not a form). */
export async function cancelUpload(id: string): Promise<ActionState> {
  const viewer = await uploaderOrNull();
  if (!viewer) return { ok: false, message: NOT_ALLOWED };
  if (typeof id !== "string" || !isUuid(id)) {
    return { ok: false, message: "動画が見つかりません" };
  }
  await removeVideo(id);
  refresh();
  return { ok: true, message: "アップロードを中止しました" };
}

export async function deleteVideo(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return { ok: false, message: NOT_ALLOWED };
  const id = formData.get("id");
  if (typeof id !== "string" || !isUuid(id)) {
    return { ok: false, message: "動画が見つかりません" };
  }
  await removeVideo(id);
  refresh();
  redirect("/admin/videos");
}

/** Change a video's title and which labels may watch it. */
export async function updateVideo(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return { ok: false, message: NOT_ALLOWED };
  const id = formData.get("id");
  if (typeof id !== "string" || !isUuid(id)) {
    return { ok: false, message: "動画が見つかりません" };
  }
  const title = parseTitle(formData.get("title"));
  if (!title.ok) return { ok: false, message: title.error };
  const labelIds = parseLabelIds(
    formData.getAll("labelIds").map((value) => Number(value)),
  );
  if (!labelIds.ok) return { ok: false, message: labelIds.error };
  const found = await videoDb.transaction(async (tx) => {
    // Labels deleted while the form was open are skipped, not an error.
    const keep = await lockExistingLabels(tx, labelIds.value);
    const updated = await tx
      .update(videos)
      .set({ title: title.value, updatedAt: new Date() })
      .where(eq(videos.id, id))
      .returning({ id: videos.id });
    if (updated.length === 0) return false;
    await tx.delete(videoLabels).where(eq(videoLabels.videoId, id));
    if (keep.length > 0) {
      await tx
        .insert(videoLabels)
        .values(keep.map((labelId) => ({ videoId: id, labelId })))
        .onConflictDoNothing();
    }
    return true;
  });
  if (!found) return { ok: false, message: "動画が見つかりません" };
  refresh();
  return { ok: true, message: "保存しました" };
}

const NO_VIDEO = "動画が見つかりません";

/** Title, labels and range from a clip form (start/end as typed). */
function readClipForm(formData: FormData) {
  const title = parseTitle(formData.get("title"));
  const labelIds = parseLabelIds(
    formData.getAll("labelIds").map((value) => Number(value)),
  );
  const start = parseTimecode(formData.get("start"));
  const end = parseTimecode(formData.get("end"));
  return { title, labelIds, start, end };
}

/** Replace a video's labels with those of `wanted` that still exist. */
async function setLabels(tx: VideoExecutor, id: string, wanted: number[]) {
  const keep = await lockExistingLabels(tx, wanted);
  await tx.delete(videoLabels).where(eq(videoLabels.videoId, id));
  if (keep.length > 0) {
    await tx
      .insert(videoLabels)
      .values(keep.map((labelId) => ({ videoId: id, labelId })))
      .onConflictDoNothing();
  }
}

/**
 * Make a clip (切り出し) of a converted video: a time range with its own
 * title and labels, playing the source's pieces (docs/design.md "Clips").
 * Any uploader may. It has no files and counts against no quota.
 */
export async function createClip(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await uploaderOrNull();
  if (!viewer) return { ok: false, message: NOT_ALLOWED };
  const sourceId = formData.get("sourceId");
  if (typeof sourceId !== "string" || !isUuid(sourceId)) {
    return { ok: false, message: NO_VIDEO };
  }
  const form = readClipForm(formData);
  if (!form.title.ok) return { ok: false, message: form.title.error };
  if (!form.labelIds.ok) return { ok: false, message: form.labelIds.error };
  const title = form.title.value;
  const labelIds = form.labelIds.value;

  const outcome = await videoDb.transaction(async (tx) => {
    // Locked so the source can't be deleted before the clip is in.
    const [video] = await tx
      .select({
        id: videos.id,
        status: videos.status,
        sourceVideoId: videos.sourceVideoId,
        durationSeconds: videos.durationSeconds,
        originalName: videos.originalName,
        uploadBytes: videos.uploadBytes,
      })
      .from(videos)
      .where(eq(videos.id, sourceId))
      .for("key share");
    if (!video) return { ok: false as const, message: NO_VIDEO };
    if (video.sourceVideoId !== null) {
      return {
        ok: false as const,
        message: "切り出しからは切り出せません。元の動画から切り出してください",
      };
    }
    if (video.status !== "ready" || video.durationSeconds === null) {
      return {
        ok: false as const,
        message: "変換が終わった動画だけ切り出せます",
      };
    }
    const range = checkClipRange(form.start, form.end, video.durationSeconds);
    if (!range.ok) return range;
    const { start, end } = range;
    const now = new Date();
    const [clip] = await tx
      .insert(videos)
      .values({
        title,
        uploadedBy: viewer.username,
        status: "ready",
        // Upload fields mirror the source (the columns require them); a clip
        // stores nothing, so it counts nothing (stored_bytes 0).
        originalName: video.originalName,
        uploadBytes: video.uploadBytes,
        receivedBytes: video.uploadBytes,
        uploadedAt: now,
        convertedAt: now,
        durationSeconds: clipLength(start, end),
        sourceVideoId: video.id,
        clipStartSeconds: start,
        clipEndSeconds: end,
      })
      .returning({ id: videos.id });
    await setLabels(tx, clip.id, labelIds);
    return { ok: true as const };
  });
  if (!outcome.ok) return outcome;
  refresh();
  return { ok: true, message: "切り出しを作りました" };
}

/**
 * Change a clip's title, labels and range. A new range ends its open
 * playbacks (`changed`) and drops its cached pieces, which were cut for the
 * old one.
 */
export async function updateClip(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  if (!(await uploaderOrNull())) return { ok: false, message: NOT_ALLOWED };
  const id = formData.get("id");
  if (typeof id !== "string" || !isUuid(id)) {
    return { ok: false, message: NO_VIDEO };
  }
  const form = readClipForm(formData);
  if (!form.title.ok) return { ok: false, message: form.title.error };
  if (!form.labelIds.ok) return { ok: false, message: form.labelIds.error };
  const title = form.title.value;
  const labelIds = form.labelIds.value;

  const outcome = await videoDb.transaction(async (tx) => {
    const [clip] = await tx
      .select({
        id: videos.id,
        sourceVideoId: videos.sourceVideoId,
        clipStart: videos.clipStartSeconds,
        clipEnd: videos.clipEndSeconds,
      })
      .from(videos)
      .where(eq(videos.id, id))
      .for("update");
    if (!clip?.sourceVideoId) return { ok: false as const, message: NO_VIDEO };
    const [source] = await tx
      .select({ durationSeconds: videos.durationSeconds })
      .from(videos)
      .where(eq(videos.id, clip.sourceVideoId));
    if (source?.durationSeconds == null) {
      return { ok: false as const, message: NO_VIDEO };
    }
    // A time sent back as the form showed it keeps its stored value, so a
    // save that only changes the title or labels never moves the range.
    const range = checkClipRange(
      keepIfUnchanged(form.start, clip.clipStart),
      keepIfUnchanged(form.end, clip.clipEnd),
      source.durationSeconds,
    );
    if (!range.ok) return range;
    const { start, end } = range;
    const moved = start !== clip.clipStart || end !== clip.clipEnd;
    await tx
      .update(videos)
      .set({
        title,
        clipStartSeconds: start,
        clipEndSeconds: end,
        durationSeconds: clipLength(start, end),
        updatedAt: new Date(),
      })
      .where(eq(videos.id, clip.id));
    await setLabels(tx, clip.id, labelIds);
    if (moved) await endPlaybacksOf(tx, [clip.id], "changed");
    return { ok: true as const, moved, id: clip.id };
  });
  if (!outcome.ok) return outcome;
  const storage = storageState();
  // Best effort: pieces cut for the old range no longer decrypt anyway
  // (lib/playback.ts binds them to the range), and the worker trims the
  // cache.
  if (outcome.moved && storage.enabled) {
    await removeCachedPieces(storage.dir, outcome.id).catch(() => {});
  }
  refresh();
  return { ok: true, message: "保存しました" };
}
