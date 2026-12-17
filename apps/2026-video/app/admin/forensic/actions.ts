"use server";

import { open, rm } from "node:fs/promises";

import { and, eq, inArray, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { forensicJobs, videos } from "@/db/schema";
import { getViewer, type Viewer } from "@/lib/access";
import type { ActionState } from "@/lib/action-state";
import { isUuid, pendingUploadBytes } from "@/lib/admin-data";
import { FORENSIC_MAX_OPEN, parseForensicSize } from "@/lib/forensic-rules";
import {
  ensureForensicDir,
  forensicPath,
  freeDiskBytes,
  storageState,
} from "@/lib/storage";
import {
  cleanOriginalName,
  MIN_FREE_DISK_BYTES,
  UPLOAD_CHUNK_BYTES,
  UPLOAD_START_LOCK,
} from "@/lib/upload-rules";
import { videoDb } from "@/lib/video-db";

/*
 * Leak checks (docs/design.md, "Invisible mark"). Uploaders only; every
 * action checks the caller itself, as actions can be POSTed directly.
 */

const NOT_ALLOWED = "この操作にはアップローダーの権限が必要です";

async function uploaderOrNull(): Promise<Viewer | null> {
  const viewer = await getViewer();
  return viewer?.isUploader ? viewer : null;
}

export type StartForensicResult =
  { ok: true; id: string; chunkBytes: number } | { ok: false; message: string };

/**
 * Reserve a check: its file under forensic/ and its row, `uploading`. The
 * browser then sends the file to /api/forensic/<id>.
 */
export async function startForensic(input: {
  fileName: unknown;
  size: unknown;
  videoId: unknown;
}): Promise<StartForensicResult> {
  const viewer = await uploaderOrNull();
  if (!viewer) return { ok: false, message: NOT_ALLOWED };
  const storage = storageState();
  if (!storage.enabled) return { ok: false, message: storage.reason };
  const size = parseForensicSize(input?.size);
  if (!size.ok) return { ok: false, message: size.error };
  const videoId =
    typeof input?.videoId === "string" && isUuid(input.videoId)
      ? input.videoId
      : null;
  const fileName = cleanOriginalName(input?.fileName);

  await ensureForensicDir(storage.dir);
  const id = crypto.randomUUID();
  const file = await open(forensicPath(storage.dir, id), "wx", 0o600);
  await file.close();

  let refusal: string | null = null;
  try {
    refusal = await videoDb.transaction(async (tx) => {
      // The same lock as video uploads: both reserve room on one disk.
      await tx.execute(sql`select pg_advisory_xact_lock(${UPLOAD_START_LOCK})`);
      const [open] = await tx
        .select({ count: sql<number>`count(*)::int` })
        .from(forensicJobs)
        .where(
          inArray(forensicJobs.status, ["uploading", "queued", "running"]),
        );
      if ((open?.count ?? 0) >= FORENSIC_MAX_OPEN) {
        return "調べている途中のファイルが多すぎます。終わってからもう一度試してください";
      }
      // Bytes still to arrive, uploads and checks alike, before free disk
      // (as reserveUpload does).
      const { incomingBytes } = await pendingUploadBytes(tx);
      const free = await freeDiskBytes(storage.dir);
      if (free - incomingBytes - size.value < MIN_FREE_DISK_BYTES) {
        return "サーバーのディスクの空きが足りません。管理者に連絡してください";
      }
      if (videoId) {
        const [video] = await tx
          .select({ id: videos.id })
          .from(videos)
          .where(and(eq(videos.id, videoId), eq(videos.status, "ready")));
        if (!video) return "選んだ動画が見つかりません";
      }
      await tx.insert(forensicJobs).values({
        id,
        requestedBy: viewer.username,
        fileName,
        uploadBytes: size.value,
        videoId,
      });
      return null;
    });
  } catch (error) {
    await rm(forensicPath(storage.dir, id), { force: true });
    throw error;
  }
  if (refusal) {
    await rm(forensicPath(storage.dir, id), { force: true });
    return { ok: false, message: refusal };
  }
  revalidatePath("/admin/forensic");
  return { ok: true, id, chunkBytes: UPLOAD_CHUNK_BYTES };
}

/**
 * Delete a check: its row, and its file if it is still there. A running one
 * is left alone (the worker deletes its file when done).
 */
export async function deleteForensic(id: unknown): Promise<ActionState> {
  if (!(await uploaderOrNull())) return { ok: false, message: NOT_ALLOWED };
  if (typeof id !== "string" || !isUuid(id)) {
    return { ok: false, message: "見つかりません" };
  }
  const deleted = await videoDb
    .delete(forensicJobs)
    .where(
      and(
        eq(forensicJobs.id, id),
        inArray(forensicJobs.status, ["uploading", "queued", "done", "failed"]),
      ),
    )
    .returning({ id: forensicJobs.id });
  if (deleted.length === 0) {
    return { ok: false, message: "調べている途中なので削除できません" };
  }
  const storage = storageState();
  if (storage.enabled) {
    await rm(forensicPath(storage.dir, id), { force: true });
  }
  revalidatePath("/admin/forensic");
  return { ok: true, message: "削除しました" };
}
