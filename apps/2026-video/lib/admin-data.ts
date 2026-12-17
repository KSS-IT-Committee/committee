import "server-only";

import { users } from "@kss/db/schema";
import { asc, count, desc, eq, inArray, sql, sum } from "drizzle-orm";

import {
  forensicJobs,
  labels,
  uploaders,
  userLabels,
  videoLabels,
  videos,
} from "@/db/schema";
import { appdataDb } from "@/lib/appdata-db";
import { videoDb, type VideoExecutor } from "@/lib/video-db";

/** Reads for the uploader admin pages. Writes live in app/admin/actions.ts. */

export type LabelSummary = { id: number; name: string; memberCount: number };

export async function listLabels(): Promise<LabelSummary[]> {
  return videoDb
    .select({
      id: labels.id,
      name: labels.name,
      memberCount: count(userLabels.username),
    })
    .from(labels)
    .leftJoin(userLabels, eq(userLabels.labelId, labels.id))
    .groupBy(labels.id, labels.name)
    .orderBy(asc(labels.name));
}

export async function getLabel(
  id: number,
): Promise<{ id: number; name: string } | null> {
  const [row] = await videoDb
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .where(eq(labels.id, id))
    .limit(1);
  return row ?? null;
}

export type LabelMember = {
  username: string;
  createdBy: string | null;
  createdAt: Date;
};

export async function listLabelMembers(
  labelId: number,
): Promise<LabelMember[]> {
  return videoDb
    .select({
      username: userLabels.username,
      createdBy: userLabels.createdBy,
      createdAt: userLabels.createdAt,
    })
    .from(userLabels)
    .where(eq(userLabels.labelId, labelId))
    .orderBy(asc(userLabels.username));
}

export type UploaderRow = {
  username: string;
  quotaBytes: number;
  createdBy: string | null;
  createdAt: Date;
};

export async function listUploaders(): Promise<
  (UploaderRow & { usedBytes: number })[]
> {
  const [rows, usage] = await Promise.all([
    videoDb
      .select({
        username: uploaders.username,
        quotaBytes: uploaders.quotaBytes,
        createdBy: uploaders.createdBy,
        createdAt: uploaders.createdAt,
      })
      .from(uploaders)
      .orderBy(asc(uploaders.username)),
    videoDb
      .select({ username: videos.uploadedBy, used: QUOTA_USE })
      .from(videos)
      .groupBy(videos.uploadedBy),
  ]);
  const used = new Map(usage.map((u) => [u.username, u.used]));
  return rows.map((row) => ({
    ...row,
    usedBytes: used.get(row.username) ?? 0,
  }));
}

/** Sum of every uploader's quota, in bytes. */
export async function totalQuotaBytes(): Promise<number> {
  const [row] = await videoDb
    .select({ total: sum(uploaders.quotaBytes) })
    .from(uploaders);
  return Number(row?.total ?? 0);
}

/**
 * Which of `usernames` exist as event-login accounts (appdata.users). There is
 * no foreign key across the two databases, so every username the admin pages
 * store goes through this first.
 */
export async function existingUsernames(
  usernames: string[],
): Promise<Set<string>> {
  if (usernames.length === 0) return new Set();
  const rows = await appdataDb
    .select({ username: users.username })
    .from(users)
    .where(inArray(users.username, usernames));
  return new Set(rows.map((row) => row.username));
}

/* ───────────────────────────── videos ───────────────────────────── */

/**
 * What videos count against a quota: the upload size until converted, the
 * converted size once ready, nothing once failed (docs/design.md).
 */
const QUOTA_USE = sql<number>`coalesce(sum(case
  when ${videos.status} = 'ready' then ${videos.storedBytes}
  when ${videos.status} = 'failed' then 0
  else ${videos.uploadBytes} end), 0)`.mapWith(Number);

/** Bytes the uploader's videos count for against their quota. */
export async function quotaUsedBytes(
  username: string,
  db: VideoExecutor = videoDb,
): Promise<number> {
  const [row] = await db
    .select({ used: QUOTA_USE })
    .from(videos)
    .where(eq(videos.uploadedBy, username));
  return row?.used ?? 0;
}

/**
 * Everyone's uploads not yet converted (`pendingBytes`), and how much of the
 * files still arriving is yet to come (`incomingBytes`): video uploads and
 * leaked copies sent for checking (forensic_jobs), which share the disk.
 */
export async function pendingUploadBytes(
  db: VideoExecutor = videoDb,
): Promise<{ pendingBytes: number; incomingBytes: number }> {
  const [row] = await db
    .select({
      pending: sql<number>`coalesce(sum(${videos.uploadBytes}), 0)`.mapWith(
        Number,
      ),
      incoming:
        sql<number>`coalesce(sum(case when ${videos.status} = 'uploading'
        then ${videos.uploadBytes} - ${videos.receivedBytes} else 0 end), 0)`.mapWith(
          Number,
        ),
    })
    .from(videos)
    .where(inArray(videos.status, ["uploading", "queued", "converting"]));
  const [checks] = await db
    .select({
      incoming:
        sql<number>`coalesce(sum(${forensicJobs.uploadBytes} - ${forensicJobs.receivedBytes}), 0)`.mapWith(
          Number,
        ),
    })
    .from(forensicJobs)
    .where(eq(forensicJobs.status, "uploading"));
  return {
    pendingBytes: row?.pending ?? 0,
    incomingBytes: (row?.incoming ?? 0) + (checks?.incoming ?? 0),
  };
}

export type VideoRow = {
  id: string;
  title: string;
  uploadedBy: string;
  status: (typeof videos.status.enumValues)[number];
  originalName: string;
  uploadBytes: number;
  receivedBytes: number;
  storedBytes: number;
  error: string | null;
  createdAt: Date;
  durationSeconds: number | null;
  /** The converted sizes (480, 720, 1080…); empty until ready. */
  qualities: number[];
  labels: { id: number; name: string }[];
  /** For a clip (切り出し): its source and range (source seconds). */
  sourceVideoId: string | null;
  clipStartSeconds: number | null;
  clipEndSeconds: number | null;
};

const VIDEO_COLUMNS = {
  id: videos.id,
  title: videos.title,
  uploadedBy: videos.uploadedBy,
  status: videos.status,
  originalName: videos.originalName,
  uploadBytes: videos.uploadBytes,
  receivedBytes: videos.receivedBytes,
  storedBytes: videos.storedBytes,
  error: videos.error,
  createdAt: videos.createdAt,
  durationSeconds: videos.durationSeconds,
  renditions: videos.renditions,
  sourceVideoId: videos.sourceVideoId,
  clipStartSeconds: videos.clipStartSeconds,
  clipEndSeconds: videos.clipEndSeconds,
};

type VideoColumns = Omit<VideoRow, "labels" | "qualities"> & {
  renditions: { quality: number }[] | null;
};

async function withLabels(rows: VideoColumns[]): Promise<VideoRow[]> {
  if (rows.length === 0) return [];
  const links = await videoDb
    .select({
      videoId: videoLabels.videoId,
      id: labels.id,
      name: labels.name,
    })
    .from(videoLabels)
    .innerJoin(labels, eq(labels.id, videoLabels.labelId))
    .where(
      inArray(
        videoLabels.videoId,
        rows.map((row) => row.id),
      ),
    )
    .orderBy(asc(labels.name));
  return rows.map(({ renditions, ...row }) => ({
    ...row,
    qualities: (renditions ?? []).map((r) => r.quality),
    labels: links
      .filter((link) => link.videoId === row.id)
      .map(({ id, name }) => ({ id, name })),
  }));
}

/**
 * Every video, newest first, each followed by its clips (切り出し) in the
 * order they start.
 */
export async function listVideos(): Promise<VideoRow[]> {
  const rows = await withLabels(
    await videoDb
      .select(VIDEO_COLUMNS)
      .from(videos)
      .orderBy(desc(videos.createdAt)),
  );
  const clipsBySource = new Map<string, VideoRow[]>();
  for (const row of rows) {
    if (row.sourceVideoId === null) continue;
    const list = clipsBySource.get(row.sourceVideoId) ?? [];
    list.push(row);
    clipsBySource.set(row.sourceVideoId, list);
  }
  return rows
    .filter((row) => row.sourceVideoId === null)
    .flatMap((row) => [
      row,
      ...(clipsBySource.get(row.id) ?? []).sort(
        (a, b) => (a.clipStartSeconds ?? 0) - (b.clipStartSeconds ?? 0),
      ),
    ]);
}

/** A video's clips (切り出し), in the order they start. */
export async function listClips(sourceId: string): Promise<VideoRow[]> {
  if (!isUuid(sourceId)) return [];
  const rows = await videoDb
    .select(VIDEO_COLUMNS)
    .from(videos)
    .where(eq(videos.sourceVideoId, sourceId))
    .orderBy(asc(videos.clipStartSeconds), asc(videos.createdAt));
  return withLabels(rows);
}

export async function getVideo(id: string): Promise<VideoRow | null> {
  if (!isUuid(id)) return null;
  const rows = await videoDb
    .select(VIDEO_COLUMNS)
    .from(videos)
    .where(eq(videos.id, id))
    .limit(1);
  const [video] = await withLabels(rows);
  return video ?? null;
}

/** All labels, for the label pickers. */
export async function allLabels(): Promise<{ id: number; name: string }[]> {
  return videoDb
    .select({ id: labels.id, name: labels.name })
    .from(labels)
    .orderBy(asc(labels.name));
}

export function isUuid(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    value,
  );
}
