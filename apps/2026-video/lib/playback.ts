import "server-only";

import { randomBytes } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  rm,
  utimes,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import { pieceFetches, playbackSessions, videos } from "@/db/schema";
import { activeBlock } from "@/lib/blocks";
import { clipPieces, type PlannedPiece, wholePieces } from "@/lib/clip";
import { pipeThrough } from "@/lib/ffmpeg";
import { markFilter, markKey, markWindows } from "@/lib/forensic-mark";
import { pieceStarts, Slots } from "@/lib/play-plan";
import {
  cacheAad,
  cacheKey,
  newPlaybackCode,
  viewerKey,
  watermarkSeeds,
} from "@/lib/play-token";
import { storageState } from "@/lib/storage";
import {
  decryptBlob,
  decryptSegment,
  encryptBlob,
  parseMasterKey,
  segmentAad,
  unwrapDataKey,
} from "@/lib/video-crypto";
import { videoDb, type VideoExecutor } from "@/lib/video-db";
import {
  cachePiecePath,
  type EncodeMode,
  isVideoId,
  segmentName,
  type StoredRendition,
  videoPath,
} from "@/lib/video-layout";
import { pieceEncodeArgs, watermarkText } from "@/lib/watermark";

/**
 * Watching (docs/design.md, "Watching"): who may watch what, playbacks, and
 * turning a stored piece into the watermarked piece one viewer receives,
 * through the per-viewer cache. The HTTP side is app/api/play/.
 */

/* ───────────────────────────── setup ───────────────────────────── */

export type PlaybackSetup =
  | { enabled: true; dir: string; master: Buffer }
  | { enabled: false; reason: string };

let masterCache: { text: string; key: Buffer } | null = null;

/** Whether this container can play videos, and with what. */
export function playbackSetup(): PlaybackSetup {
  if (process.env.IS_PR_PREVIEW === "true") {
    return { enabled: false, reason: "プレビュー環境では再生できません" };
  }
  const storage = storageState();
  if (!storage.enabled) return { enabled: false, reason: storage.reason };
  const text = process.env.VIDEO_MASTER_KEY ?? "";
  if (masterCache?.text !== text) {
    try {
      masterCache = { text, key: parseMasterKey(text) };
    } catch {
      return {
        enabled: false,
        reason: "再生の準備ができていません（VIDEO_MASTER_KEY が未設定です）",
      };
    }
  }
  return { enabled: true, dir: storage.dir, master: masterCache.key };
}

const FONT_FILE =
  process.env.VIDEO_FONT_FILE ?? "/usr/share/fonts/dejavu/DejaVuSans.ttf";

/**
 * The invisible mark (lib/forensic-mark.ts) goes into every newly encoded
 * piece unless VIDEO_FORENSIC_MARK is `off` (an escape hatch, not a mode).
 */
const FORENSIC_MARK = process.env.VIDEO_FORENSIC_MARK !== "off";

/** Watermark encoders at once in this container (docs/design.md). */
const ENCODERS = 3;
/** How long a piece may wait for an encoder before the player retries. */
const ENCODER_WAIT_MS = 20_000;
const ENCODE_TIMEOUT_MS = 60_000;

/** At most this many 1080p playbacks at once (other viewers). */
export const MAX_1080_PLAYBACKS = 2;
/** A playback with no fetch or heartbeat for this long counts as over. */
const ACTIVE_SECONDS = 45;

/* ───────────────────────────── access ───────────────────────────── */

export type WatchableVideo = {
  id: string;
  title: string;
  durationSeconds: number | null;
  convertedAt: Date | null;
};

/**
 * SQL condition: the user may watch the video in `videos` — an uploader, or
 * holding one of its labels (docs/design.md, "Who can do what").
 */
function mayWatch(username: string) {
  return sql`(
    exists (select 1 from uploaders u where u.username = ${username})
    or exists (
      select 1 from video_labels vl
      join user_labels ul on ul.label_id = vl.label_id
      where vl.video_id = ${videos.id} and ul.username = ${username}))`;
}

/** Converted videos the user may watch, newest first. */
export async function listWatchable(
  username: string,
): Promise<WatchableVideo[]> {
  return videoDb
    .select({
      id: videos.id,
      title: videos.title,
      durationSeconds: videos.durationSeconds,
      convertedAt: videos.convertedAt,
    })
    .from(videos)
    .where(and(eq(videos.status, "ready"), mayWatch(username)))
    .orderBy(desc(videos.convertedAt));
}

export type ClipRange = {
  sourceId: string;
  sourceTitle: string;
  start: number;
  end: number;
};

export type PlayableVideo = WatchableVideo & {
  /** The stored video whose pieces are played: the source for a clip. */
  mediaId: string;
  /** Its sizes and data key. */
  renditions: StoredRendition[];
  wrappedKey: string;
  /** For a clip, its range of the source; null for a whole video. */
  clip: ClipRange | null;
};

const source = alias(videos, "source");

/**
 * The video if it is converted and the user may watch it, else null. A clip
 * is watched through its own labels and plays its source's pieces.
 */
export async function playableVideo(
  username: string,
  id: string | null,
): Promise<PlayableVideo | null> {
  if (id === null || !isVideoId(id)) return null;
  const [row] = await videoDb
    .select({
      id: videos.id,
      title: videos.title,
      durationSeconds: videos.durationSeconds,
      convertedAt: videos.convertedAt,
      renditions: videos.renditions,
      wrappedKey: videos.wrappedKey,
      sourceId: videos.sourceVideoId,
      clipStart: videos.clipStartSeconds,
      clipEnd: videos.clipEndSeconds,
      sourceTitle: source.title,
      sourceStatus: source.status,
      sourceRenditions: source.renditions,
      sourceWrappedKey: source.wrappedKey,
    })
    .from(videos)
    .leftJoin(source, eq(source.id, videos.sourceVideoId))
    .where(
      and(eq(videos.id, id), eq(videos.status, "ready"), mayWatch(username)),
    )
    .limit(1);
  if (!row) return null;
  const base = {
    id: row.id,
    title: row.title,
    durationSeconds: row.durationSeconds,
    convertedAt: row.convertedAt,
  };
  if (row.sourceId === null) {
    if (!row.renditions?.length || !row.wrappedKey) return null;
    return {
      ...base,
      mediaId: row.id,
      renditions: row.renditions,
      wrappedKey: row.wrappedKey,
      clip: null,
    };
  }
  if (
    row.sourceStatus !== "ready" ||
    !row.sourceRenditions?.length ||
    !row.sourceWrappedKey ||
    row.clipStart === null ||
    row.clipEnd === null
  ) {
    return null;
  }
  return {
    ...base,
    mediaId: row.sourceId,
    renditions: row.sourceRenditions,
    wrappedKey: row.sourceWrappedKey,
    clip: {
      sourceId: row.sourceId,
      sourceTitle: row.sourceTitle ?? "",
      start: row.clipStart,
      end: row.clipEnd,
    },
  };
}

/**
 * The pieces a viewer of `video` gets at one size: every stored piece of a
 * whole video, or a clip's range with its first and last piece cut.
 */
export function plannedPieces(
  video: Pick<PlayableVideo, "clip">,
  rendition: StoredRendition,
): PlannedPiece[] {
  const starts = pieceStarts(rendition.segmentSeconds);
  return video.clip
    ? clipPieces(
        starts,
        rendition.segmentSeconds,
        video.clip.start,
        video.clip.end,
      )
    : wholePieces(starts, rendition.segmentSeconds);
}

/* ─────────────────────────── playbacks ─────────────────────────── */

export type Playback = typeof playbackSessions.$inferSelect;

/** Why a playback can't go on: 404 when it is gone, 409 when it ended. */
export type Refusal = { status: 404 | 409 | 429; reason: string };

// Transaction-scoped advisory locks (first key: what is locked).
const USER_LOCK = 1; // second key: hashtext(username)
const SLOTS_LOCK = 2; // second key: 1080, the 1080p reservations

/**
 * SQL condition: the playback holds a 1080p reservation — open, on 1080p,
 * and seen within ACTIVE_SECONDS. One silent for longer has given its slot
 * up and must be admitted again before it gets another 1080p piece.
 */
const holds1080 = sql`(${playbackSessions.endedAt} is null
  and ${playbackSessions.quality} >= 1080
  and ${playbackSessions.lastSeenAt} > now() - make_interval(secs => ${ACTIVE_SECONDS}))`;

type Tx = Parameters<Parameters<typeof videoDb.transaction>[0]>[0];

async function count1080(tx: Tx, except: SQL): Promise<number> {
  const [row] = await tx
    .select({ n: sql<number>`count(*)`.mapWith(Number) })
    .from(playbackSessions)
    .where(and(holds1080, except));
  return row?.n ?? 0;
}

/**
 * Open a playback, ending the user's other open ones: one playback per user
 * (the older player is told it was replaced on its next request). A user's
 * starts are serialized, so two at once end up as one open playback; the
 * partial unique index on open playbacks backs that up. A 1080p start is
 * admitted under the reservation lock, counting only other users' playbacks
 * (the user's own is about to end); with no room it opens at `fallback`.
 * A blocked user gets nothing: checked under the same per-user lock the
 * worker takes to block (worker/alerts.ts), so no start slips in between.
 */
export async function openPlayback(input: {
  username: string;
  video: Pick<PlayableVideo, "id" | "title" | "clip">;
  quality: number;
  fallback: number | null;
  userAgent: string | null;
}): Promise<
  | { blocked: true }
  | { blocked: false; playback: Playback; downgraded: boolean }
> {
  return videoDb.transaction(async (tx) => {
    await tx.execute(
      sql`select pg_advisory_xact_lock(${USER_LOCK}, hashtext(${input.username}))`,
    );
    if (await activeBlock(input.username, tx)) return { blocked: true };
    let quality = input.quality;
    let downgraded = false;
    if (quality >= 1080 && input.fallback !== null) {
      await tx.execute(sql`select pg_advisory_xact_lock(${SLOTS_LOCK}, 1080)`);
      const others = await count1080(
        tx,
        ne(playbackSessions.username, input.username),
      );
      if (others >= MAX_1080_PLAYBACKS) {
        quality = input.fallback;
        downgraded = true;
      }
    }
    await tx
      .update(playbackSessions)
      .set({ endedAt: sql`now()`, endReason: "replaced" })
      .where(
        and(
          eq(playbackSessions.username, input.username),
          isNull(playbackSessions.endedAt),
        ),
      );
    const [playback] = await tx
      .insert(playbackSessions)
      .values({
        username: input.username,
        videoId: input.video.id,
        // What was played, kept after the video is deleted (design, "Logs").
        playedVideoId: input.video.id,
        videoTitle: input.video.title,
        sourceVideoId: input.video.clip?.sourceId ?? null,
        sourceTitle: input.video.clip?.sourceTitle ?? null,
        clipStartSeconds: input.video.clip?.start ?? null,
        clipEndSeconds: input.video.clip?.end ?? null,
        code: newPlaybackCode(),
        quality,
        userAgent: input.userAgent?.slice(0, 300) ?? null,
      })
      .returning();
    return { blocked: false, playback, downgraded };
  });
}

/**
 * End the open playbacks of these videos (or clips): `deleted` before a
 * video goes, `changed` when a clip's range changes. Each player is told on
 * its next request. The records stay (design, "Logs").
 */
export async function endPlaybacksOf(
  db: VideoExecutor,
  videoIds: string[],
  reason: "deleted" | "changed",
): Promise<void> {
  if (videoIds.length === 0) return;
  await db
    .update(playbackSessions)
    .set({ endedAt: sql`now()`, endReason: reason })
    .where(
      and(
        inArray(playbackSessions.videoId, videoIds),
        isNull(playbackSessions.endedAt),
      ),
    );
}

export async function getPlayback(id: string): Promise<Playback | null> {
  if (!isVideoId(id)) return null;
  const [row] = await videoDb
    .select()
    .from(playbackSessions)
    .where(eq(playbackSessions.id, id))
    .limit(1);
  return row ?? null;
}

/** After an update matched no open playback: why. */
async function endedOrGone(id: string): Promise<Refusal> {
  const row = await getPlayback(id);
  if (!row) return { status: 404, reason: "not-found" };
  return { status: 409, reason: row.endReason ?? "ended" };
}

/**
 * Admit one piece request before any media work: the playback must still
 * be open, and a 1080p piece needs a 1080p reservation — kept while the
 * playback stays active on 1080p, otherwise taken now if fewer than
 * MAX_1080_PLAYBACKS other playbacks hold one (checked and taken under one
 * lock). A smaller piece keeps any live reservation until it is served
 * (`noteServedQuality`), so a failed downshift frees nothing early.
 */
export async function claimPiece(
  id: string,
  quality: number,
): Promise<Refusal | null> {
  if (quality >= 1080) {
    return videoDb.transaction(async (tx) => {
      await tx.execute(sql`select pg_advisory_xact_lock(${SLOTS_LOCK}, 1080)`);
      const [row] = await tx
        .select({
          endedAt: playbackSessions.endedAt,
          endReason: playbackSessions.endReason,
          holds: sql<boolean>`${holds1080}`,
        })
        .from(playbackSessions)
        .where(eq(playbackSessions.id, id))
        .for("update");
      if (!row) return { status: 404, reason: "not-found" } as const;
      if (row.endedAt) {
        return { status: 409, reason: row.endReason ?? "ended" } as const;
      }
      if (!row.holds) {
        const others = await count1080(tx, ne(playbackSessions.id, id));
        if (others >= MAX_1080_PLAYBACKS) {
          return { status: 429, reason: "busy-1080" } as const;
        }
      }
      await tx
        .update(playbackSessions)
        .set({ lastSeenAt: sql`now()`, quality })
        .where(eq(playbackSessions.id, id));
      return null;
    });
  }
  const [row] = await videoDb
    .update(playbackSessions)
    .set({
      lastSeenAt: sql`now()`,
      // A lapsed 1080p reservation is not revived by a smaller piece.
      quality: sql`case when ${holds1080} then ${playbackSessions.quality} else ${quality} end`,
    })
    .where(and(eq(playbackSessions.id, id), isNull(playbackSessions.endedAt)))
    .returning({ id: playbackSessions.id });
  return row ? null : endedOrGone(id);
}

/** A piece of `quality` was served: the playback is on that size now. */
export async function noteServedQuality(
  id: string,
  quality: number,
): Promise<void> {
  await videoDb
    .update(playbackSessions)
    .set({ quality })
    .where(
      and(
        eq(playbackSessions.id, id),
        isNull(playbackSessions.endedAt),
        ne(playbackSessions.quality, quality),
      ),
    );
}

/**
 * Record a heartbeat on an open playback; the refusal when it is not open.
 * It keeps a live 1080p reservation alive (a paused player stays on 1080p)
 * but does not revive a lapsed one: the next 1080p piece is admitted again.
 */
export async function recordHeartbeat(
  id: string,
  beat: { position: number | null; buffered: number | null; playing: boolean },
): Promise<Refusal | null> {
  const [row] = await videoDb
    .update(playbackSessions)
    .set({
      lastSeenAt: sql`case when ${playbackSessions.quality} < 1080 or ${holds1080} then now() else ${playbackSessions.lastSeenAt} end`,
      lastHeartbeatAt: sql`now()`,
      heartbeats: sql`${playbackSessions.heartbeats} + 1`,
      positionSeconds: beat.position,
      bufferedSeconds: beat.buffered,
      playing: beat.playing,
    })
    .where(and(eq(playbackSessions.id, id), isNull(playbackSessions.endedAt)))
    .returning({ id: playbackSessions.id });
  return row ? null : endedOrGone(id);
}

export type FetchLog = Omit<typeof pieceFetches.$inferInsert, "id">;

/** Add a line to the viewing log; a failure here never fails the request. */
export async function logPieceFetch(entry: FetchLog): Promise<void> {
  try {
    await videoDb.insert(pieceFetches).values(entry);
  } catch (error) {
    console.error("piece log failed", error);
  }
}

/* ──────────────────────────── pieces ──────────────────────────── */

const encoders = new Slots(ENCODERS);

/** Data keys by video, so a busy playback doesn't unwrap one per piece. */
const dataKeys = new Map<string, Buffer>();

function dataKeyOf(master: Buffer, video: PlayableVideo): Buffer {
  let key = dataKeys.get(video.mediaId);
  if (!key) {
    key = unwrapDataKey(master, video.mediaId, video.wrappedKey);
    if (dataKeys.size > 200) dataKeys.clear();
    dataKeys.set(video.mediaId, key);
  }
  return key;
}

let markKeyCache: { master: Buffer; key: Buffer } | null = null;

function markKeyOf(master: Buffer): Buffer {
  if (markKeyCache?.master !== master) {
    markKeyCache = { master, key: markKey(master) };
  }
  return markKeyCache.key;
}

/**
 * The invisible mark's filter for one piece (lib/forensic-mark.ts), or null
 * (logged) when it can't be made: then the piece goes out without it.
 * `timing` is the size's, when the caller already has it.
 */
async function markFor(
  setup: { dir: string; master: Buffer },
  video: PlayableVideo,
  code: string,
  quality: number,
  piece: PlannedPiece,
  timing: Timing | null,
): Promise<string | null> {
  try {
    const rendition = video.renditions.find((r) => r.quality === quality);
    if (!rendition) throw new Error("no such size");
    const start = (timing ?? (await sizeTiming(setup, video, quality))).start;
    return markFilter({
      key: markKeyOf(setup.master),
      mediaId: video.mediaId,
      code,
      windows: markWindows(
        start,
        rendition.segmentSeconds,
        piece.from,
        piece.to,
      ),
      width: rendition.width,
      height: rendition.height,
    });
  } catch (error) {
    console.error("invisible mark unavailable; piece made without it", {
      video: video.id,
      quality,
      piece: piece.from,
      error: (error as Error).message,
    });
    return null;
  }
}

/** One stored piece, decrypted (in memory only). */
async function storedPiece(
  setup: { dir: string; master: Buffer },
  video: PlayableVideo,
  quality: number,
  index: number,
): Promise<Buffer> {
  const file = path.join(
    videoPath(setup.dir, video.mediaId),
    segmentName(quality, index),
  );
  return decryptSegment(
    dataKeyOf(setup.master, video),
    segmentAad(video.mediaId, quality, index),
    await readFile(file),
  );
}

export type Timing = { start: number; hasAudio: boolean };

/** Probes by video and size, finished or still running. */
const timings = new Map<string, Promise<Timing>>();
/** ffprobe runs at once in this container. */
const probes = new Slots(2);

/**
 * Where a size's first piece starts on the stored timeline (the MPEG-TS
 * muxer starts at ~1.4 s, not 0) and whether it has sound. The player
 * shifts every piece back by `start`, and a clip is cut at `start` + its
 * times, so its times are the ones the player shows (where 「ここを開始に」
 * reads them). `start` is the sound's start when there is sound, ~23 ms
 * before the first picture (the AAC encoder's priming): counting from the
 * picture instead leaves the sound starting after 0, and the player would
 * wait at 0 for it forever. Read once per size and remembered;
 * starts that arrive while it is being read share that read, and a failed
 * read is forgotten so the next start tries again.
 */
export function sizeTiming(
  setup: { dir: string; master: Buffer },
  video: PlayableVideo,
  quality: number,
): Promise<Timing> {
  const key = `${video.mediaId}:${quality}`;
  let timing = timings.get(key);
  if (!timing) {
    const probe = probeTiming(setup, video, quality);
    timing = probe;
    if (timings.size > 500) timings.clear();
    timings.set(key, probe);
    probe.catch(() => {
      if (timings.get(key) === probe) timings.delete(key);
    });
  }
  return timing;
}

async function probeTiming(
  setup: { dir: string; master: Buffer },
  video: PlayableVideo,
  quality: number,
): Promise<Timing> {
  const release = await probes.acquire(20_000);
  try {
    const plain = await storedPiece(setup, video, quality, 0);
    const output = await pipeThrough(
      "ffprobe",
      [
        "-v",
        "error",
        "-f",
        "mpegts",
        "-show_entries",
        "format=start_time:stream=codec_type",
        "-of",
        "json",
        "pipe:0",
      ],
      plain,
      20_000,
    );
    const info = JSON.parse(output.toString()) as {
      format?: { start_time?: string };
      streams?: { codec_type?: string }[];
    };
    const start = Number(info.format?.start_time);
    return {
      start: Number.isFinite(start) ? start : 0,
      hasAudio: (info.streams ?? []).some((s) => s.codec_type === "audio"),
    };
  } finally {
    release();
  }
}

export type ServedPiece = {
  data: Buffer;
  cacheHit: boolean;
  mode: EncodeMode;
  code: string;
  tookMs: number;
};

/** A cached piece: 2-byte header length, JSON header, then the fMP4. */
function packCached(header: { code: string; mode: EncodeMode }, data: Buffer) {
  const head = Buffer.from(JSON.stringify(header));
  const length = Buffer.alloc(2);
  length.writeUInt16BE(head.length);
  return Buffer.concat([length, head, data]);
}

function unpackCached(plain: Buffer): {
  header: { code: string; mode: EncodeMode };
  data: Buffer;
} {
  const length = plain.readUInt16BE(0);
  const header = JSON.parse(plain.subarray(2, 2 + length).toString());
  return { header, data: plain.subarray(2 + length) };
}

export class EncodersBusy extends Error {}

/**
 * The piece as this viewer gets it: watermarked with their username and the
 * playback's code. From the per-viewer cache when it holds one (either
 * mode; a cached piece keeps the code of the playback that made it, and the
 * log records which code was served), else encoded now and cached.
 */
export async function watermarkedPiece(input: {
  setup: { dir: string; master: Buffer };
  video: PlayableVideo;
  playback: Pick<Playback, "id" | "username" | "code">;
  quality: number;
  /** The piece's number for this viewer (a clip counts from its start). */
  index: number;
  piece: PlannedPiece;
  mode: EncodeMode;
}): Promise<ServedPiece> {
  const { setup, video, playback, quality, index, piece, mode } = input;
  const started = Date.now();
  const viewer = viewerKey(setup.master, playback.username);
  const key = cacheKey(setup.master);
  // Cached pieces sit under the video (or clip) watched; a clip's are bound
  // to its range too, so pieces cut for an older range never decrypt.
  const cacheId = video.clip
    ? `${video.id}@${video.clip.start}-${video.clip.end}`
    : video.id;

  for (const tryMode of mode === "normal"
    ? (["normal", "fast"] as const)
    : (["fast", "normal"] as const)) {
    const file = cachePiecePath(
      setup.dir,
      video.id,
      viewer,
      quality,
      index,
      tryMode,
    );
    let sealed: Buffer;
    try {
      sealed = await readFile(file);
    } catch {
      continue;
    }
    try {
      const { header, data } = unpackCached(
        decryptBlob(
          key,
          cacheAad(cacheId, viewer, quality, index, tryMode),
          sealed,
        ),
      );
      // Least recently watched is evicted first (worker/): mark it watched.
      const now = new Date();
      await utimes(file, now, now).catch(() => {});
      return {
        data,
        cacheHit: true,
        mode: header.mode,
        code: header.code,
        tookMs: Date.now() - started,
      };
    } catch {
      // Unreadable or tampered: never served. Removing it is best effort;
      // the other mode or a fresh encode follows either way.
      await rm(file, { force: true }).catch(() => {});
    }
  }

  const parts: Buffer[] = [];
  for (let i = piece.from; i <= piece.to; i++) {
    // Consecutive MPEG-TS pieces of one muxer run join into one stream.
    parts.push(await storedPiece(setup, video, quality, i));
  }
  const plain = parts.length === 1 ? parts[0] : Buffer.concat(parts);
  // A cut in stored time: a size's second 0 is its first piece's start
  // (the player shifts by it), so source second s is at timing.start + s.
  const cutting = piece.cutFrom !== null || piece.cutTo !== null;
  const timing = cutting ? await sizeTiming(setup, video, quality) : null;
  // The invisible mark is placed on the same stored timeline. It is never
  // worth failing a piece for: without it the piece is made as before.
  let mark = FORENSIC_MARK
    ? await markFor(setup, video, playback.code, quality, piece, timing)
    : null;
  const encode = () =>
    pipeThrough(
      "nice",
      [
        "-n",
        "10",
        "ffmpeg",
        ...pieceEncodeArgs({
          mode,
          height: quality,
          text: watermarkText(playback.username, playback.code),
          seeds: watermarkSeeds(setup.master, playback.id),
          fontFile: FONT_FILE,
          mark,
          cut:
            timing && cutting
              ? {
                  from:
                    piece.cutFrom === null
                      ? null
                      : timing.start + piece.cutFrom,
                  to: piece.cutTo === null ? null : timing.start + piece.cutTo,
                  hasAudio: timing.hasAudio,
                }
              : null,
        }),
      ],
      plain,
      ENCODE_TIMEOUT_MS,
    );
  let release: () => void;
  try {
    release = await encoders.acquire(ENCODER_WAIT_MS);
  } catch {
    throw new EncodersBusy();
  }
  let data: Buffer;
  try {
    try {
      data = await encode();
    } catch (error) {
      // Failed with the mark (not for taking too long): try once without.
      if (!mark || /timed out/.test((error as Error).message)) throw error;
      console.error("piece encode with the invisible mark failed", {
        video: video.id,
        quality,
        index,
        error: (error as Error).message.slice(-300),
      });
      mark = null;
      data = await encode();
    }
  } finally {
    release();
  }

  // A piece that should carry the mark but doesn't is served, not cached:
  // the next request tries again.
  if (FORENSIC_MARK && !mark) {
    return {
      data,
      cacheHit: false,
      mode,
      code: playback.code,
      tookMs: Date.now() - started,
    };
  }

  const file = cachePiecePath(
    setup.dir,
    video.id,
    viewer,
    quality,
    index,
    mode,
  );
  try {
    await mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const temp = `${file}.${randomBytes(6).toString("hex")}.tmp`;
    await writeFile(
      temp,
      encryptBlob(
        key,
        cacheAad(cacheId, viewer, quality, index, mode),
        packCached({ code: playback.code, mode }, data),
      ),
      { mode: 0o600 },
    );
    await rename(temp, file);
  } catch (error) {
    // Serving matters more than caching.
    console.error("piece cache write failed", error);
  }
  return {
    data,
    cacheHit: false,
    mode,
    code: playback.code,
    tookMs: Date.now() - started,
  };
}

/** For tests and the admin page: encoders busy / waiting now. */
export function encoderLoad(): { active: number; queued: number } {
  return { active: encoders.active, queued: encoders.queued };
}
