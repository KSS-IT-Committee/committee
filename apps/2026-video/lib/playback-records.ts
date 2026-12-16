import "server-only";

import { sql } from "drizzle-orm";

import { videoDb } from "@/lib/video-db";
import { isVideoId } from "@/lib/video-layout";

/**
 * The viewing records for the uploaders' pages (/admin/playbacks, and 最近の
 * 視聴 on each video's page): playbacks with what was served and refused.
 * Kept 30 days (worker/housekeeping.ts), whether or not the video still
 * exists (docs/design.md, "Logs").
 */

export const RECORDS_PER_PAGE = 50;
export const FETCHES_PER_PAGE = 500;
const MAX_PAGE = 10_000;

/** A page number from the query: a whole number 1–10000, else 1. */
export function pageNumber(value: string | null | undefined): number {
  if (!value || !/^\d{1,5}$/.test(value)) return 1;
  return Math.min(MAX_PAGE, Math.max(1, Number(value)));
}

export type PlaybackRecord = {
  id: string;
  username: string;
  code: string;
  createdAt: Date;
  lastSeenAt: Date;
  endedAt: Date | null;
  endReason: string | null;
  /** Open and heard from within the last minute. */
  live: boolean;
  userAgent: string | null;
  /** The video or clip played; null once deleted. */
  videoId: string | null;
  /** Its id even once deleted (null on rows older than the snapshot). */
  playedVideoId: string | null;
  /** Its title now, or as it was when played if it is gone. */
  title: string | null;
  deleted: boolean;
  /** For a clip: its source and range (source seconds). */
  sourceVideoId: string | null;
  sourceTitle: string | null;
  clipStart: number | null;
  clipEnd: number | null;
  heartbeats: number;
  lastHeartbeatAt: Date | null;
  positionSeconds: number | null;
  bufferedSeconds: number | null;
  playing: boolean | null;
  /** Pieces served, requests refused, sizes served. */
  served: number;
  refused: number;
  qualities: number[];
  /** The viewer is blocked now (step 6), whatever this playback did. */
  userBlocked: boolean;
};

export type RecordFilter = {
  /** Watermark code, as read off a copy (case and spaces ignored). */
  code?: string | null;
  username?: string | null;
  /** A video: its playbacks and those of its clips. */
  videoId?: string | null;
};

/** A watermark code from a search box: upper case, no spaces; else null. */
export function cleanCode(value: string | null | undefined): string | null {
  const code = (value ?? "").replace(/\s+/g, "").toUpperCase();
  return /^[0-9A-Z]{1,8}$/.test(code) ? code : null;
}

type Row = Record<string, unknown>;

const num = (value: unknown) => (value === null ? null : Number(value));
const date = (value: unknown) =>
  value === null
    ? null
    : value instanceof Date
      ? value
      : new Date(String(value));

function toRecord(row: Row): PlaybackRecord {
  return {
    id: String(row.id),
    username: String(row.username),
    code: String(row.code),
    createdAt: date(row.created_at)!,
    lastSeenAt: date(row.last_seen_at)!,
    endedAt: date(row.ended_at),
    endReason: (row.end_reason as string | null) ?? null,
    live: row.live === true,
    userAgent: (row.user_agent as string | null) ?? null,
    videoId: (row.video_id as string | null) ?? null,
    playedVideoId: (row.played_video_id as string | null) ?? null,
    title: (row.title as string | null) ?? null,
    deleted: row.video_exists !== true,
    sourceVideoId: (row.source_video_id as string | null) ?? null,
    sourceTitle: (row.source_title as string | null) ?? null,
    clipStart: num(row.clip_start_seconds),
    clipEnd: num(row.clip_end_seconds),
    heartbeats: Number(row.heartbeats ?? 0),
    lastHeartbeatAt: date(row.last_heartbeat_at),
    positionSeconds: num(row.position_seconds),
    bufferedSeconds: num(row.buffered_seconds),
    playing: (row.playing as boolean | null) ?? null,
    served: Number(row.served ?? 0),
    refused: Number(row.refused ?? 0),
    qualities: ((row.qualities as unknown[] | null) ?? [])
      .map(Number)
      .sort((a, b) => a - b),
    userBlocked: row.user_blocked === true,
  };
}

/**
 * The record's columns: the playback, the video's current title (or the
 * snapshot once deleted) and its piece totals. `where` filters `ps`.
 */
function recordQuery(where: ReturnType<typeof sql>, limit: number, offset = 0) {
  return sql`
    select ps.id, ps.username, ps.code, ps.created_at, ps.last_seen_at,
      ps.ended_at, ps.end_reason, ps.user_agent, ps.video_id,
      (ps.ended_at is null and ps.last_seen_at > now() - interval '60 seconds') as live,
      coalesce(ps.played_video_id, ps.video_id) as played_video_id,
      coalesce(v.title, ps.video_title) as title,
      (v.id is not null) as video_exists,
      coalesce(ps.source_video_id, v.source_video_id) as source_video_id,
      coalesce(src.title, ps.source_title) as source_title,
      coalesce(ps.clip_start_seconds, v.clip_start_seconds) as clip_start_seconds,
      coalesce(ps.clip_end_seconds, v.clip_end_seconds) as clip_end_seconds,
      ps.heartbeats, ps.last_heartbeat_at, ps.position_seconds,
      ps.buffered_seconds, ps.playing,
      f.served, f.refused, f.qualities,
      exists (select 1 from viewer_blocks vb
        where vb.username = ps.username and vb.lifted_at is null) as user_blocked
    from playback_sessions ps
    left join videos v on v.id = ps.video_id
    left join videos src on src.id = coalesce(ps.source_video_id, v.source_video_id)
    left join lateral (
      select
        count(*) filter (where pf.status = 200) as served,
        count(*) filter (where pf.status <> 200) as refused,
        coalesce(array_agg(distinct pf.quality)
          filter (where pf.status = 200 and pf.quality is not null), '{}') as qualities
      from piece_fetches pf where pf.session_id = ps.id
    ) f on true
    where ${where}
    order by ps.created_at desc, ps.id
    limit ${limit} offset ${offset}`;
}

function filterSql(filter: RecordFilter) {
  const parts = [sql`true`];
  const code = cleanCode(filter.code);
  if (filter.code && !code) parts.push(sql`false`);
  // Its own code, or one a piece it was served carried: a cached piece
  // keeps the code of the playback that made it.
  if (code) {
    parts.push(
      sql`(ps.code = ${code} or ps.id in (select pf.session_id from piece_fetches pf where pf.watermark_code = ${code}))`,
    );
  }
  if (filter.username) parts.push(sql`ps.username = ${filter.username}`);
  if (filter.videoId) {
    if (!isVideoId(filter.videoId)) parts.push(sql`false`);
    else {
      parts.push(
        sql`(ps.played_video_id = ${filter.videoId} or ps.video_id = ${filter.videoId} or ps.source_video_id = ${filter.videoId})`,
      );
    }
  }
  return sql.join(parts, sql` and `);
}

/** One page of records, newest first, and whether there are more. */
export async function listPlaybackRecords(
  filter: RecordFilter,
  page = 1,
  perPage = RECORDS_PER_PAGE,
): Promise<{ records: PlaybackRecord[]; more: boolean }> {
  const offset = (pageNumber(String(page)) - 1) * perPage;
  const rows = (await videoDb.execute(
    recordQuery(filterSql(filter), perPage + 1, offset),
  )) as unknown as Row[];
  return {
    records: rows.slice(0, perPage).map(toRecord),
    more: rows.length > perPage,
  };
}

export async function getPlaybackRecord(
  id: string,
): Promise<PlaybackRecord | null> {
  if (!isVideoId(id)) return null;
  const rows = (await videoDb.execute(
    recordQuery(sql`ps.id = ${id}`, 1),
  )) as unknown as Row[];
  return rows[0] ? toRecord(rows[0]) : null;
}

export type PieceFetchRecord = {
  createdAt: Date;
  quality: number | null;
  pieceIndex: number | null;
  status: number;
  cacheHit: boolean | null;
  mode: string | null;
  watermarkCode: string | null;
  bytes: number | null;
  tookMs: number | null;
  /** Why it was refused (rate, parallel, ticket-expired, …); null if not. */
  reason: string | null;
};

/** One page of a playback's piece requests in order, and how many in all. */
export async function listPieceFetches(
  sessionId: string,
  page = 1,
  perPage = FETCHES_PER_PAGE,
): Promise<{ fetches: PieceFetchRecord[]; total: number }> {
  if (!isVideoId(sessionId)) return { fetches: [], total: 0 };
  const offset = (pageNumber(String(page)) - 1) * perPage;
  const [rows, counted] = await Promise.all([
    videoDb.execute(sql`
      select created_at, quality, piece_index, status, cache_hit, mode,
        watermark_code, bytes, took_ms, reason
      from piece_fetches where session_id = ${sessionId}
      order by created_at, id limit ${perPage} offset ${offset}`),
    videoDb.execute(sql`
      select count(*) as n from piece_fetches where session_id = ${sessionId}`),
  ]);
  const total = Number((counted as unknown as Row[])[0]?.n ?? 0);
  const fetches = (rows as unknown as Row[]).map((row) => ({
    createdAt: date(row.created_at)!,
    quality: num(row.quality),
    pieceIndex: num(row.piece_index),
    status: Number(row.status),
    cacheHit: (row.cache_hit as boolean | null) ?? null,
    mode: (row.mode as string | null) ?? null,
    watermarkCode: (row.watermark_code as string | null) ?? null,
    bytes: num(row.bytes),
    tookMs: num(row.took_ms),
    reason: (row.reason as string | null) ?? null,
  }));
  return { fetches, total };
}

/** Why a playback ended, for people. */
export const END_REASON_TEXT: Record<string, string> = {
  replaced: "別の再生に置き換え",
  deleted: "動画が削除された",
  changed: "範囲が変更された",
  blocked: "自動ブロック",
  ended: "終了",
};

/** Why a piece request was refused (piece_fetches.reason), for people. */
export const FETCH_REASON_TEXT: Record<string, string> = {
  rate: "回数制限",
  parallel: "同時取得",
  "busy-1080": "1080p 混雑",
  "ticket-expired": "許可の期限切れ",
  "ticket-forged": "不正な許可",
  forbidden: "再生画面以外",
  "cross-site": "他のサイトから",
  "bad-request": "不正な要求",
  "not-found": "見つからない",
  busy: "混雑",
  unavailable: "失敗",
  ...END_REASON_TEXT,
};

/** What a piece request's status means, for people. */
export const FETCH_STATUS_TEXT: Record<number, string> = {
  200: "送信",
  400: "不正な要求",
  403: "拒否（チケット・送信元）",
  404: "見つからない／権限なし",
  409: "再生は終了済み",
  429: "制限（回数・1080p）",
  503: "混雑・失敗",
};
