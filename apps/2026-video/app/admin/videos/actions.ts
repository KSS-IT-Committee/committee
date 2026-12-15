"use server";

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
  removeVideoFiles,
  storageState,
  uploadPath,
} from "@/lib/storage";
import {
  ABANDONED_UPLOAD_MS,
  cleanOriginalName,
  parseLabelIds,
  parseTitle,
  parseUploadSize,
  UPLOAD_CHUNK_BYTES,
  uploadRefusal,
} from "@/lib/upload-rules";
import { videoDb } from "@/lib/video-db";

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

/** Labels that exist among `ids`; the rest were deleted meanwhile. */
async function existingLabelIds(ids: number[]): Promise<number[]> {
  if (ids.length === 0) return [];
  const rows = await videoDb
    .select({ id: labels.id })
    .from(labels)
    .where(inArray(labels.id, ids));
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

  const outcome = await videoDb.transaction(async (tx) => {
    await tx.execute(sql`select pg_advisory_xact_lock(${UPLOAD_START_LOCK})`);

    const [uploader] = await tx
      .select({ quotaBytes: uploaders.quotaBytes })
      .from(uploaders)
      .where(eq(uploaders.username, viewer.username));
    if (!uploader) return { ok: false as const, message: NOT_ALLOWED };

    const known = labelIds.value.length
      ? await tx
          .select({ id: labels.id })
          .from(labels)
          .where(inArray(labels.id, labelIds.value))
      : [];
    if (known.length !== labelIds.value.length) {
      return {
        ok: false as const,
        message:
          "選んだラベルの一部が削除されています。ページを読み込み直してください",
      };
    }

    const [usedBytes, pending, freeBytes] = await Promise.all([
      quotaUsedBytes(viewer.username, tx),
      pendingUploadBytes(tx),
      freeDiskBytes(storage.dir),
    ]);
    const refusal = uploadRefusal({
      size: size.value,
      quotaBytes: uploader.quotaBytes,
      usedBytes,
      pendingBytes: pending.pendingBytes,
      incomingBytes: pending.incomingBytes,
      freeDiskBytes: freeBytes,
    });
    if (refusal) return { ok: false as const, message: refusal };

    const [video] = await tx
      .insert(videos)
      .values({
        title: title.value,
        uploadedBy: viewer.username,
        originalName,
        uploadBytes: size.value,
      })
      .returning({ id: videos.id });
    if (labelIds.value.length > 0) {
      await tx
        .insert(videoLabels)
        .values(
          labelIds.value.map((labelId) => ({ videoId: video.id, labelId })),
        );
    }
    return { ok: true as const, id: video.id };
  });
  if (!outcome.ok) return outcome;

  try {
    // "wx": a fresh file, never an existing one.
    const file = await open(uploadPath(storage.dir, outcome.id), "wx", 0o600);
    await file.close();
  } catch (error) {
    await videoDb.delete(videos).where(eq(videos.id, outcome.id));
    throw error;
  }
  refresh();
  return { ok: true, id: outcome.id, chunkBytes: UPLOAD_CHUNK_BYTES };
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
  // The id read back from the database, not the caller's.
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
  // Labels deleted while the form was open are skipped, not an error.
  const keep = await existingLabelIds(labelIds.value);

  const found = await videoDb.transaction(async (tx) => {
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
