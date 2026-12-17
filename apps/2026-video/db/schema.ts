import { sql } from "drizzle-orm";
import {
  type AnyPgColumn,
  bigint,
  bigserial,
  boolean,
  check,
  doublePrecision,
  index,
  integer,
  jsonb,
  pgEnum,
  pgTable,
  primaryKey,
  serial,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";

import type { StoredRendition } from "../lib/video-layout";

/**
 * Schema of this app's own `video` database. It is NOT `appdata`: logins and
 * sessions stay in `appdata` (read through @kss/shared/session), while who may
 * upload and who may watch what lives here.
 *
 * Usernames are the shared login's `appdata.users.username` (varchar(32)).
 * There is no foreign key across the two databases, so the app checks that a
 * username exists in `appdata` before storing it.
 */

// 10 GiB, the default per-uploader quota (docs/design.md).
export const DEFAULT_UPLOADER_QUOTA_BYTES = 10 * 1024 * 1024 * 1024;

/**
 * Labels group viewers. A viewer may watch a video when they hold at least one
 * of the video's labels.
 */
export const labels = pgTable("labels", {
  id: serial("id").primaryKey(),
  name: varchar("name", { length: 64 }).notNull().unique(),
  createdAt: timestamp("created_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

/** Which labels a user holds. One user can hold several labels. */
export const userLabels = pgTable(
  "user_labels",
  {
    username: varchar("username", { length: 32 }).notNull(),
    labelId: integer("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
    // Uploader who granted the label; null for rows inserted by hand.
    createdBy: varchar("created_by", { length: 32 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.username, table.labelId] }),
    index("user_labels_label_id_idx").on(table.labelId),
  ],
);

/**
 * Uploaders are this app's admins: they upload and delete videos, manage
 * labels, read the viewing logs and lift automatic blocks. The first one is
 * inserted by hand with SQL (see docs/design.md).
 */
export const uploaders = pgTable(
  "uploaders",
  {
    username: varchar("username", { length: 32 }).primaryKey(),
    quotaBytes: bigint("quota_bytes", { mode: "number" })
      .notNull()
      .default(DEFAULT_UPLOADER_QUOTA_BYTES),
    // Uploader who added this one; null for the first, inserted by hand.
    createdBy: varchar("created_by", { length: 32 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    check("uploaders_quota_non_negative", sql`${table.quotaBytes} >= 0`),
  ],
);

/**
 * Where a video is in its life:
 * - `uploading`: the browser is still sending pieces (receivedBytes grows).
 * - `queued`: the whole file has arrived and waits for the worker.
 * - `converting`: the worker is making the 480p/720p/1080p versions.
 * - `ready`: converted and encrypted; the original upload is gone.
 * - `failed`: conversion failed (see `error`); nothing is kept on disk.
 */
export const videoStatus = pgEnum("video_status", [
  "uploading",
  "queued",
  "converting",
  "ready",
  "failed",
]);

/**
 * Uploaded videos. The id is random (it will appear in URLs). Quotas count a
 * video at `uploadBytes` until it is ready, then at `storedBytes`, and failed
 * videos at nothing (docs/design.md).
 */
export const videos = pgTable(
  "videos",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    title: varchar("title", { length: 200 }).notNull(),
    // The uploader whose quota the video counts against. Not a foreign key:
    // the video stays (and keeps counting) if they stop being an uploader.
    uploadedBy: varchar("uploaded_by", { length: 32 }).notNull(),
    status: videoStatus("status").notNull().default("uploading"),
    // Name of the file the uploader picked; shown to uploaders only.
    originalName: varchar("original_name", { length: 255 }).notNull(),
    // Size declared when the upload started; every piece is checked against it.
    uploadBytes: bigint("upload_bytes", { mode: "number" }).notNull(),
    receivedBytes: bigint("received_bytes", { mode: "number" })
      .notNull()
      .default(0),
    // Size of the converted, encrypted files once ready.
    storedBytes: bigint("stored_bytes", { mode: "number" })
      .notNull()
      .default(0),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Last time anything changed; abandoned uploads are found by it.
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // When the last piece arrived.
    uploadedAt: timestamp("uploaded_at", { withTimezone: true }),
    // Conversion (worker/): how many times it was started, when the current
    // or last one began, and when it finished.
    attempts: integer("attempts").notNull().default(0),
    conversionStartedAt: timestamp("conversion_started_at", {
      withTimezone: true,
    }),
    convertedAt: timestamp("converted_at", { withTimezone: true }),
    // Filled in once ready.
    durationSeconds: doublePrecision("duration_seconds"),
    renditions: jsonb("renditions").$type<StoredRendition[]>(),
    // The video's data key, encrypted with VIDEO_MASTER_KEY
    // (lib/video-crypto.ts). Useless without the master key.
    wrappedKey: text("wrapped_key"),
    // A clip (切り出し, docs/design.md "Clips"): a time range of a converted
    // video, with its own title and labels but no files of its own. Ready
    // from the start, stored_bytes 0 (no quota); its pieces come from the
    // source. Deleting the source deletes its clips. Clips of clips are not
    // made (the app checks; source_video_id of the source is null).
    sourceVideoId: uuid("source_video_id").references(
      (): AnyPgColumn => videos.id,
      { onDelete: "cascade" },
    ),
    clipStartSeconds: doublePrecision("clip_start_seconds"),
    clipEndSeconds: doublePrecision("clip_end_seconds"),
  },
  (table) => [
    index("videos_uploaded_by_idx").on(table.uploadedBy),
    index("videos_status_idx").on(table.status),
    index("videos_source_video_id_idx").on(table.sourceVideoId),
    check(
      "videos_clip_range",
      sql`(${table.sourceVideoId} is null and ${table.clipStartSeconds} is null and ${table.clipEndSeconds} is null)
        or (${table.sourceVideoId} is not null and ${table.clipStartSeconds} is not null and ${table.clipEndSeconds} is not null
          and ${table.clipStartSeconds} >= 0 and ${table.clipEndSeconds} > ${table.clipStartSeconds})`,
    ),
    check(
      "videos_received_within_upload",
      sql`${table.receivedBytes} >= 0 and ${table.receivedBytes} <= ${table.uploadBytes}`,
    ),
    check("videos_upload_positive", sql`${table.uploadBytes} > 0`),
    check("videos_stored_non_negative", sql`${table.storedBytes} >= 0`),
  ],
);

/** Which labels may watch a video (a viewer needs one of them). */
export const videoLabels = pgTable(
  "video_labels",
  {
    videoId: uuid("video_id")
      .notNull()
      .references(() => videos.id, { onDelete: "cascade" }),
    labelId: integer("label_id")
      .notNull()
      .references(() => labels.id, { onDelete: "cascade" }),
  },
  (table) => [
    primaryKey({ columns: [table.videoId, table.labelId] }),
    index("video_labels_label_id_idx").on(table.labelId),
  ],
);

/**
 * One playback of a video: what the player is allowed to fetch (step 5,
 * docs/design.md "Watching"). A user has at most one open playback; starting
 * another ends the older one (`end_reason` = `replaced`). The watermark burned
 * into pieces shows the username and `code`. Kept 30 days (the worker purges
 * them), so the viewing logs can be read back with them.
 */
export const playbackSessions = pgTable(
  "playback_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    username: varchar("username", { length: 32 }).notNull(),
    // The video (or clip) played; null once it is deleted. The record stays
    // for the whole 30 days so a watermark code can still be traced, with
    // what was played kept in the snapshot columns below.
    videoId: uuid("video_id").references(() => videos.id, {
      onDelete: "set null",
    }),
    // Snapshot taken when the playback starts: the video's id (kept after
    // it is deleted, no foreign key) and title, and for a clip its source
    // (id and title) and range in the source's seconds. Null on rows from
    // before these columns existed.
    playedVideoId: uuid("played_video_id"),
    videoTitle: varchar("video_title", { length: 200 }),
    sourceVideoId: uuid("source_video_id"),
    sourceTitle: varchar("source_title", { length: 200 }),
    clipStartSeconds: doublePrecision("clip_start_seconds"),
    clipEndSeconds: doublePrecision("clip_end_seconds"),
    // Short code in the watermark, so a leaked copy names the playback too.
    code: varchar("code", { length: 8 }).notNull(),
    // The size the player is fetching now (1080p is limited; see design).
    quality: smallint("quality").notNull(),
    userAgent: varchar("user_agent", { length: 300 }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Any piece fetch or heartbeat; a playback silent for a minute is over.
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true }),
    endReason: varchar("end_reason", { length: 16 }),
    // Player heartbeats (every ~15 s): step 6 compares them with piece
    // fetches to tell a player from a downloader.
    heartbeats: integer("heartbeats").notNull().default(0),
    lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true }),
    positionSeconds: doublePrecision("position_seconds"),
    bufferedSeconds: doublePrecision("buffered_seconds"),
    playing: boolean("playing"),
  },
  (table) => [
    index("playback_sessions_username_idx").on(table.username),
    index("playback_sessions_created_at_idx").on(table.createdAt),
    // The admin pages look playbacks up by watermark code and by video.
    index("playback_sessions_code_idx").on(table.code),
    index("playback_sessions_video_id_idx").on(table.videoId),
    index("playback_sessions_played_video_id_idx").on(table.playedVideoId),
    index("playback_sessions_source_video_id_idx").on(table.sourceVideoId),
    // The one-open-playback rule, enforced (openPlayback also serializes
    // a user's starts, so the second one ends the first instead of failing).
    uniqueIndex("playback_sessions_open_username_idx")
      .on(table.username)
      .where(sql`${table.endedAt} is null`),
  ],
);

/**
 * Every piece request that reached a playback, allowed or refused (the
 * viewing log, docs/design.md). No foreign keys, so the log outlives a
 * deleted video or playback; kept 30 days (the worker purges it).
 */
export const pieceFetches = pgTable(
  "piece_fetches",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    // Every request from a logged-in user is a row, refusals included. The
    // playback (and its video) is null when the request named none of the
    // user's playbacks; size and piece are null when they were missing or
    // out of range.
    sessionId: uuid("session_id"),
    username: varchar("username", { length: 32 }).notNull(),
    videoId: uuid("video_id"),
    quality: smallint("quality"),
    pieceIndex: integer("piece_index"),
    // HTTP status sent: 200, or why it was refused (400, 403, 404, 409, 429,
    // 503).
    status: smallint("status").notNull(),
    // Served from the per-viewer cache, and how it had been encoded
    // (`normal` / `fast`), and the watermark code burned into it.
    cacheHit: boolean("cache_hit"),
    mode: varchar("mode", { length: 8 }),
    watermarkCode: varchar("watermark_code", { length: 8 }),
    bytes: integer("bytes"),
    tookMs: integer("took_ms"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Step 6 (warnings and blocks) reads these; null on older rows. Why a
    // request was refused (`rate`, `parallel`, `ticket-expired`, …); the
    // piece's start on the viewer's timeline; and where the player last said
    // it was and how long before this request that heartbeat came.
    reason: varchar("reason", { length: 24 }),
    pieceStartSeconds: doublePrecision("piece_start_seconds"),
    reportedPositionSeconds: doublePrecision("reported_position_seconds"),
    beatAgeSeconds: doublePrecision("beat_age_seconds"),
    // The playback's heartbeat count at this request: the difference over a
    // stretch of requests is how often the player beat meanwhile.
    beatCount: integer("beat_count"),
  },
  (table) => [
    index("piece_fetches_created_at_idx").on(table.createdAt),
    index("piece_fetches_username_created_at_idx").on(
      table.username,
      table.createdAt,
    ),
    index("piece_fetches_session_id_idx").on(table.sessionId),
    // Code search also finds playbacks that served a cached copy, which
    // carries the code of the playback that made it.
    index("piece_fetches_watermark_code_idx").on(table.watermarkCode),
  ],
);

/**
 * A warning: something suspicious in the viewing log (docs/design.md,
 * "Warnings and blocks"; rules in lib/alert-rules.ts). The worker finds
 * them; one open alert per user and rule, updated while the pattern goes
 * on. `severity` `block` means it blocked the user (viewer_blocks). Open
 * until an uploader acknowledges it (lifting a block acknowledges its
 * alert); closed ones are deleted 30 days after closing.
 */
export const alerts = pgTable(
  "alerts",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    username: varchar("username", { length: 32 }).notNull(),
    rule: varchar("rule", { length: 32 }).notNull(),
    severity: varchar("severity", { length: 8 }).notNull(),
    // One Japanese line, and the numbers and playbacks behind it.
    summary: varchar("summary", { length: 300 }).notNull(),
    evidence: jsonb("evidence")
      .$type<{
        counts: Record<string, number>;
        sessionIds: string[];
        codes: string[];
      }>()
      .notNull(),
    // The video involved, if one (no foreign key: kept after deletion).
    videoId: uuid("video_id"),
    videoTitle: varchar("video_title", { length: 200 }),
    firstSeenAt: timestamp("first_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    acknowledgedAt: timestamp("acknowledged_at", { withTimezone: true }),
    acknowledgedBy: varchar("acknowledged_by", { length: 32 }),
    ackNote: varchar("ack_note", { length: 500 }),
    // Discord (worker/notify.ts): a message is due, tries so far, last sent.
    notifyPending: boolean("notify_pending").notNull().default(false),
    notifyAttempts: integer("notify_attempts").notNull().default(0),
    notifiedAt: timestamp("notified_at", { withTimezone: true }),
    // The evidence numbers last sent, so a reminder goes only when they grew.
    notifiedCounts: jsonb("notified_counts").$type<Record<string, number>>(),
  },
  (table) => [
    uniqueIndex("alerts_open_username_rule_idx")
      .on(table.username, table.rule)
      .where(sql`${table.acknowledgedAt} is null`),
    index("alerts_last_seen_at_idx").on(table.lastSeenAt),
    index("alerts_username_idx").on(table.username),
    check("alerts_severity", sql`${table.severity} in ('warning', 'block')`),
  ],
);

/**
 * Each message the worker posted to Discord (worker/notify.ts): the global
 * limit counts these, one per post, however many alerts a summary covered.
 * Kept a day.
 */
export const alertNotifications = pgTable(
  "alert_notifications",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    sentAt: timestamp("sent_at", { withTimezone: true }).defaultNow().notNull(),
    // How many alerts it covered (1, or a summary's count).
    alerts: integer("alerts").notNull(),
  },
  (table) => [index("alert_notifications_sent_at_idx").on(table.sentAt)],
);

/**
 * A user blocked from every video (step 6). Active until an uploader lifts
 * it; at most one active block per user. Lifted ones are deleted 30 days
 * after lifting.
 */
export const viewerBlocks = pgTable(
  "viewer_blocks",
  {
    id: bigserial("id", { mode: "number" }).primaryKey(),
    username: varchar("username", { length: 32 }).notNull(),
    // The alert that caused it.
    alertId: bigint("alert_id", { mode: "number" }).references(
      () => alerts.id,
      { onDelete: "set null" },
    ),
    rule: varchar("rule", { length: 32 }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    liftedAt: timestamp("lifted_at", { withTimezone: true }),
    liftedBy: varchar("lifted_by", { length: 32 }),
    liftNote: varchar("lift_note", { length: 500 }),
  },
  (table) => [
    uniqueIndex("viewer_blocks_active_username_idx")
      .on(table.username)
      .where(sql`${table.liftedAt} is null`),
    index("viewer_blocks_username_idx").on(table.username),
  ],
);

/**
 * Checking a leaked copy for the invisible mark (docs/design.md, "Invisible
 * mark"): an uploader sends the file (to forensic/<id>.part under
 * VIDEO_STORAGE_DIR, like an upload), the worker analyses it one at a time
 * and stores what it found in `result`, then deletes the file. Rows are
 * deleted after 30 days.
 */
export const forensicJobs = pgTable(
  "forensic_jobs",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    requestedBy: varchar("requested_by", { length: 32 }).notNull(),
    // The picked file's name, shown back only.
    fileName: varchar("file_name", { length: 255 }).notNull(),
    uploadBytes: bigint("upload_bytes", { mode: "number" }).notNull(),
    receivedBytes: bigint("received_bytes", { mode: "number" })
      .notNull()
      .default(0),
    // The video the uploader thinks it is, if any; otherwise every ready
    // video is tried.
    videoId: uuid("video_id").references(() => videos.id, {
      onDelete: "set null",
    }),
    // `uploading` → `queued` → `running` → `done` / `failed`.
    status: varchar("status", { length: 16 }).notNull().default("uploading"),
    // What the worker is doing now (Japanese, shown while it runs).
    stage: varchar("stage", { length: 100 }),
    result: jsonb("result"),
    error: text("error"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    startedAt: timestamp("started_at", { withTimezone: true }),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
  },
  (table) => [
    index("forensic_jobs_created_at_idx").on(table.createdAt),
    index("forensic_jobs_status_idx").on(table.status),
    check(
      "forensic_jobs_status",
      sql`${table.status} in ('uploading', 'queued', 'running', 'done', 'failed')`,
    ),
    check(
      "forensic_jobs_received_within_upload",
      sql`${table.receivedBytes} >= 0 and ${table.receivedBytes} <= ${table.uploadBytes}`,
    ),
    check("forensic_jobs_upload_positive", sql`${table.uploadBytes} > 0`),
  ],
);
