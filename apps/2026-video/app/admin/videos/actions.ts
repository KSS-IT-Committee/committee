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
  ensureUploadsDir,
  freeDiskBytes,
  listStoredEntries,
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
 * Delete a video and its files, whatever state it is in. Any uploader may;
 * its size stops counting against its uploader's quota.
 */
async function removeVideo(id: string): Promise<boolean> {
  const [gone] = await videoDb
    .delete(videos)
    .where(eq(videos.id, id))
    .returning({ id: videos.id });
  if (!gone) return false;
  // The id read back from the database, not the caller's. If this removal
  // fails (or storage is off), removeOrphanFiles deletes the files later.
  const storage = storageState();
  if (storage.enabled) await removeVideoFiles(storage.dir, gone.id);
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
