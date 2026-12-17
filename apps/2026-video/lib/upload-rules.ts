/**
 * Limits and checks for video uploads (docs/design.md, "Storage budget").
 * Pure functions, no database or disk access, so they can be unit-tested and
 * imported by client components (the chunk size) as well as the server.
 */

import { formatSize, GIB, type Parsed } from "@/lib/admin-input";

const MIB = 1024 * 1024;

/** Size of each piece the browser sends. nginx accepts up to 25 MiB. */
export const UPLOAD_CHUNK_BYTES = 8 * MIB;

/** Uploads waiting for conversion, in total; also the largest single file. */
export const PENDING_UPLOAD_BUDGET_BYTES = 15 * GIB;

/** Uploads are refused when the disk would have less than this free. */
export const MIN_FREE_DISK_BYTES = 40 * GIB;

/**
 * Serialises every start that reserves disk room: video uploads
 * (app/admin/videos/actions.ts) and leak checks (app/admin/forensic/
 * actions.ts) take the same lock, so neither can claim room the other has
 * just promised. Any constant works; it only has to be the same everywhere.
 */
export const UPLOAD_START_LOCK = 6_062_026;

/** An upload nobody touched for this long is abandoned and removed. */
export const ABANDONED_UPLOAD_MS = 24 * 60 * 60 * 1000;

/**
 * An upload file with no video row is deleted once it is this old. The grace
 * covers the moment between creating a new upload's file and its row.
 */
export const ORPHAN_FILE_GRACE_MS = 60 * 60 * 1000;

/** videos.title is varchar(200). */
export const MAX_TITLE_LENGTH = 200;

/** videos.original_name is varchar(255). */
const MAX_ORIGINAL_NAME_LENGTH = 255;

export function parseTitle(value: unknown): Parsed<string> {
  if (typeof value !== "string")
    return { ok: false, error: "題名がありません" };
  const title = value.trim().replace(/\s+/g, " ");
  if (title.length === 0) return { ok: false, error: "題名を入力してください" };
  if (title.length > MAX_TITLE_LENGTH) {
    return {
      ok: false,
      error: `題名は${MAX_TITLE_LENGTH}文字以内にしてください`,
    };
  }
  return { ok: true, value: title };
}

/** The picked file's name, cut to fit; it is only shown to uploaders. */
export function cleanOriginalName(value: unknown): string {
  const name = typeof value === "string" ? value.trim() : "";
  // Drop control characters; keep everything else as the uploader named it.

  const clean = name.replace(/[\u0000-\u001f\u007f]/g, "");
  return clean.slice(0, MAX_ORIGINAL_NAME_LENGTH) || "(名前なし)";
}

/** A list of label ids (positive integers), de-duplicated. */
export function parseLabelIds(value: unknown): Parsed<number[]> {
  if (!Array.isArray(value))
    return { ok: false, error: "ラベルの指定が不正です" };
  const ids: number[] = [];
  for (const item of value) {
    if (
      typeof item !== "number" ||
      !Number.isInteger(item) ||
      item < 1 ||
      item > 2_147_483_647
    ) {
      return { ok: false, error: "ラベルの指定が不正です" };
    }
    if (!ids.includes(item)) ids.push(item);
  }
  return { ok: true, value: ids };
}

export function parseUploadSize(value: unknown): Parsed<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, error: "ファイルが空か、サイズが不正です" };
  }
  if (value > PENDING_UPLOAD_BUDGET_BYTES) {
    return {
      ok: false,
      error: `ファイルが大きすぎます（${formatSize(value)}）。1本 ${formatSize(PENDING_UPLOAD_BUDGET_BYTES)} までです`,
    };
  }
  return { ok: true, value };
}

export type UploadRoom = {
  /** The new file's size. */
  size: number;
  /** The uploader's quota. */
  quotaBytes: number;
  /** What the uploader's videos already count for (see quotaUsage). */
  usedBytes: number;
  /** Total size of uploads not yet converted, everyone's. */
  pendingBytes: number;
  /** Bytes still to arrive for uploads in progress, everyone's. */
  incomingBytes: number;
  /** Free space on the storage disk now. */
  freeDiskBytes: number;
};

/** Why an upload of this size can't start now, or null if it can. */
export function uploadRefusal(room: UploadRoom): string | null {
  if (room.usedBytes + room.size > room.quotaBytes) {
    const left = Math.max(0, room.quotaBytes - room.usedBytes);
    return `容量が足りません。残り ${formatSize(left)}、このファイルは ${formatSize(room.size)} です`;
  }
  if (room.pendingBytes + room.size > PENDING_UPLOAD_BUDGET_BYTES) {
    return "変換待ちの動画が多すぎます。変換が終わってからもう一度試してください";
  }
  if (
    room.freeDiskBytes - room.incomingBytes - room.size <
    MIN_FREE_DISK_BYTES
  ) {
    return "サーバーのディスクの空きが足りません。管理者に連絡してください";
  }
  return null;
}

/**
 * What a piece of an upload must look like: it starts where the last one
 * ended, isn't empty, isn't bigger than a chunk, and doesn't run past the
 * declared size. A piece shorter than a chunk is only allowed at the end.
 */
export function chunkProblem(chunk: {
  offset: number;
  length: number;
  receivedBytes: number;
  uploadBytes: number;
}): string | null {
  const { offset, length, receivedBytes, uploadBytes } = chunk;
  if (offset !== receivedBytes) return "offset";
  if (length <= 0 || length > UPLOAD_CHUNK_BYTES) return "length";
  if (offset + length > uploadBytes) return "length";
  if (length < UPLOAD_CHUNK_BYTES && offset + length !== uploadBytes) {
    return "length";
  }
  return null;
}
