/**
 * Leak checks (docs/design.md, "Invisible mark"): which video a leaked copy
 * is, and whose playback it came from. `analyzeLeak` does the work for both
 * ways in: the worker's queue (forensic_jobs, an uploader sends the file on
 * /admin/forensic) and the command line (worker/forensic-cli.ts).
 *
 * Candidates come from the viewing logs of that video and its clips (kept
 * 30 days): every playback's code, and every viewer with the codes their
 * pieces actually carried (a cached piece keeps the code of the playback
 * that made it; piece_fetches.watermark_code records which was served).
 */

import { readdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";

import type { Sql } from "postgres";

import { clipPieces, type PlannedPiece, wholePieces } from "../lib/clip.ts";
import {
  type Alignment,
  alternativePlacement,
  audioFeatures,
  findPlacements,
  type Hypothesis,
  type Placement,
  placeSameLeak,
  refineOffset,
  type Series,
  storedTimeOf,
  type Window,
} from "../lib/forensic-align.ts";
import {
  blindDecode,
  closestRival,
  falseMatchBound,
  HINT_P,
  MATCH_P,
  signsCache,
  verdictOf,
} from "../lib/forensic-detect.ts";
import { encodePayload, markKey, pieceSigns } from "../lib/forensic-mark.ts";
import type {
  ForensicResult,
  ScoredPlayback,
  ScoredViewer,
} from "../lib/forensic-result.ts";
import { pieceStarts } from "../lib/play-plan.ts";
import {
  decryptSegment,
  segmentAad,
  unwrapDataKey,
} from "../lib/video-crypto.ts";
import {
  forensicDir,
  forensicPath,
  isVideoId,
  segmentName,
  type StoredRendition,
  videoPath,
} from "../lib/video-layout.ts";
import {
  type Analysis,
  type Candidate,
  leakRegistered,
  type LeakSound,
  measureLeak,
  PICTURE_MIN_FIT,
  placementWarp,
  probeLeak,
  type Progress,
  readLeak,
  readLeakSound,
  scoreCandidates,
  storedPictureIndex,
  storedSound,
  storedSoundIndex,
  type StoredSource,
  timingStart,
} from "./forensic.ts";

/** Jobs (and their results) are kept this long. */
export const FORENSIC_DAYS = 30;
/** An upload nobody touched for this long is dropped. */
const ABANDONED_MS = 24 * 60 * 60 * 1000;

type VideoRow = {
  id: string;
  title: string;
  renditions: StoredRendition[];
  wrappedKey: string;
};

/** The smallest stored size of a video, decrypting pieces on demand. */
function sourceOf(
  storage: string,
  master: Buffer,
  video: VideoRow,
): StoredSource {
  const rendition = [...video.renditions].sort(
    (a, b) => a.quality - b.quality,
  )[0];
  const key = unwrapDataKey(master, video.id, video.wrappedKey);
  const folder = videoPath(storage, video.id);
  return {
    mediaId: video.id,
    quality: rendition.quality,
    width: rendition.width,
    height: rendition.height,
    segmentSeconds: rendition.segmentSeconds,
    async readPiece(index) {
      const file = path.join(folder, segmentName(rendition.quality, index));
      return decryptSegment(
        key,
        segmentAad(video.id, rendition.quality, index),
        await readFile(file),
      );
    },
  };
}

/** Ready whole videos (clips play their source's pieces). */
async function readyVideos(sql: Sql, only: string | null): Promise<VideoRow[]> {
  const rows = await sql<
    {
      id: string;
      title: string;
      renditions: StoredRendition[] | null;
      wrapped_key: string | null;
      source_video_id: string | null;
    }[]
  >`
    select v.id, v.title, v.renditions, v.wrapped_key, v.source_video_id
    from videos v
    where v.status = 'ready'
      and (${only}::uuid is null or v.id = ${only}::uuid
        or v.id = (select source_video_id from videos where id = ${only}::uuid))
    order by v.converted_at desc nulls last`;
  return rows
    .filter(
      (r) =>
        r.source_video_id === null &&
        r.renditions !== null &&
        r.renditions.length > 0 &&
        r.wrapped_key !== null,
    )
    .map((r) => ({
      id: r.id,
      title: r.title,
      renditions: r.renditions ?? [],
      wrappedKey: r.wrapped_key ?? "",
    }));
}

type PlaybackRow = {
  id: string;
  username: string;
  code: string;
  created_at: Date;
  video_title: string | null;
  played_video_id: string | null;
  source_video_id: string | null;
  clip_start_seconds: number | null;
  clip_end_seconds: number | null;
};

type FetchRow = {
  session_id: string;
  quality: number;
  piece_index: number;
  watermark_code: string;
};

/**
 * The stored pieces a viewer's piece `index` at `quality` was made of, for
 * a playback of the video or of one of its clips.
 */
function storedPiecesOf(
  video: VideoRow,
  playback: PlaybackRow,
  quality: number,
  index: number,
  plans: Map<string, PlannedPiece[]>,
): number[] {
  const rendition = video.renditions.find((r) => r.quality === quality);
  if (!rendition) return [];
  const clip =
    playback.source_video_id === video.id &&
    playback.clip_start_seconds !== null &&
    playback.clip_end_seconds !== null
      ? { start: playback.clip_start_seconds, end: playback.clip_end_seconds }
      : null;
  const key = `${quality}:${clip ? `${clip.start}-${clip.end}` : "all"}`;
  let plan = plans.get(key);
  if (!plan) {
    const starts = pieceStarts(rendition.segmentSeconds);
    plan = clip
      ? clipPieces(starts, rendition.segmentSeconds, clip.start, clip.end)
      : wholePieces(starts, rendition.segmentSeconds);
    plans.set(key, plan);
  }
  const piece = plan[index];
  if (!piece) return [];
  const out: number[] = [];
  for (let i = piece.from; i <= piece.to; i++) out.push(i);
  return out;
}

const CODE = /^[0-9A-HJKMNP-TV-Z]{6}$/;

/** Every playback of the video or its clips, and what each viewer got. */
async function candidatesFor(
  sql: Sql,
  video: VideoRow,
): Promise<{
  playbacks: PlaybackRow[];
  /** Codes served per viewer per stored piece. */
  served: Map<string, Map<number, Set<string>>>;
}> {
  const playbacks = await sql<PlaybackRow[]>`
    select id, username, code, created_at, video_title, played_video_id,
      source_video_id, clip_start_seconds, clip_end_seconds
    from playback_sessions
    where played_video_id = ${video.id} or source_video_id = ${video.id}
      or (played_video_id is null and video_id = ${video.id})
    order by created_at`;
  const byId = new Map(playbacks.map((p) => [p.id, p]));
  const served = new Map<string, Map<number, Set<string>>>();
  if (playbacks.length > 0) {
    const fetches = await sql<FetchRow[]>`
      select distinct session_id, quality, piece_index, watermark_code
      from piece_fetches
      where status = 200 and watermark_code is not null
        and session_id in ${sql(playbacks.map((p) => p.id))}`;
    const plans = new Map<string, PlannedPiece[]>();
    for (const f of fetches) {
      const playback = byId.get(f.session_id);
      if (!playback || !CODE.test(f.watermark_code)) continue;
      let pieces = served.get(playback.username);
      if (!pieces) {
        pieces = new Map();
        served.set(playback.username, pieces);
      }
      for (const stored of storedPiecesOf(
        video,
        playback,
        f.quality,
        f.piece_index,
        plans,
      )) {
        let codes = pieces.get(stored);
        if (!codes) {
          codes = new Set();
          pieces.set(stored, codes);
        }
        codes.add(f.watermark_code);
      }
    }
  }
  return { playbacks, served };
}

/**
 * Features of stored videos kept between checks in this process (by media
 * and size): sound for every check, the picture's only once a check
 * needed them (decoding every frame is the slow part). Oldest dropped
 * past INDEX_BYTES (VIDEO_FORENSIC_INDEX_BYTES may lower it, for tests). A
 * check keeps its own references to what it uses, so dropping one only
 * means rebuilding it next time.
 */
type CachedIndex = {
  sound?: Series | null;
  picture?: { coarse: Series; registered: Series };
};
const indexCache = new Map<string, CachedIndex>();
const INDEX_BYTES =
  Number(process.env.VIDEO_FORENSIC_INDEX_BYTES) > 0
    ? Number(process.env.VIDEO_FORENSIC_INDEX_BYTES)
    : 256 * 1024 * 1024;

const seriesBytes = (s: Series | null | undefined) =>
  s ? s.values.reduce((a, v) => a + v.byteLength, 0) : 0;

const indexKey = (source: StoredSource) =>
  `${source.mediaId}:${source.quality}:${source.segmentSeconds.length}`;

const entryBytes = (e: CachedIndex) =>
  seriesBytes(e.sound) +
  seriesBytes(e.picture?.coarse) +
  seriesBytes(e.picture?.registered);

/** A video's cached features (an empty entry, kept, when none yet). */
function cachedIndex(source: StoredSource): CachedIndex {
  const key = indexKey(source);
  const entry = indexCache.get(key) ?? {};
  // Most recently used last.
  indexCache.delete(key);
  indexCache.set(key, entry);
  return entry;
}

/**
 * After features were added to `source`'s entry: drop the least recently
 * used entries until the cache is within INDEX_BYTES. An entry bigger than
 * that on its own serves the current check and isn't kept.
 */
function trimIndexCache(source: StoredSource): void {
  const key = indexKey(source);
  let total = 0;
  for (const e of indexCache.values()) total += entryBytes(e);
  for (const [k, e] of indexCache) {
    if (total <= INDEX_BYTES) break;
    if (k === key) continue;
    total -= entryBytes(e);
    indexCache.delete(k);
  }
  if (total > INDEX_BYTES) indexCache.delete(key);
}

/** A place in one video to measure the mark at. */
type PlaceOption = {
  video: VideoRow;
  source: StoredSource;
  windows: Alignment[];
  by: "sound" | "picture";
  /** Windows that placed it on their own, and how far they stood out. */
  support: number;
  meanZ: number;
  /** Other places the same windows fit about as well. */
  lookalikes: number;
  /** The picture path's warp misfit (lower: the leak is this picture). */
  warpCost?: number;
};

const sharesLeak = (a: PlaceOption, b: PlaceOption) =>
  placeSameLeak(a.windows, b.windows);

/**
 * Supported windows of the option's biggest part: a wrong video tends to
 * take a leak as a mosaic of short unrelated parts.
 */
function biggestPart(option: PlaceOption): number {
  const counts = new Map<number, number>();
  for (const w of option.windows) {
    if (!w.supported) continue;
    const key = Math.round(w.offset);
    let found = false;
    for (const [k, c] of counts) {
      if (Math.abs(k - key) <= 1) {
        counts.set(k, c + 1);
        found = true;
        break;
      }
    }
    if (!found) counts.set(key, 1);
  }
  return Math.max(0, ...counts.values());
}

/** A place, measured (on the first part of the leak while screening). */
type Tried = {
  option: PlaceOption;
  start: number;
  analysis: Analysis;
  scored: Scored;
  screened: boolean;
};

type Scored = {
  playbacks: PlaybackRow[];
  served: Map<string, Map<number, Set<string>>>;
  viewerCandidates: Candidate[];
  playbackCandidates: Candidate[];
  best: number;
};

/** Seconds of the leak each place is screened on before one is chosen. */
const SCREEN_SECONDS = 60;
/**
 * Places measured at most by each search (sound, then picture), so the
 * sound's places can't use up the picture's turn when the sound is
 * inconclusive (another soundtrack, a song played twice).
 */
const MAX_TRIED = 6;
/** A place counts as clearly found with this much support. */
const STRONG_Z = 8;

const isStrong = (o: PlaceOption) =>
  (o.support >= 2 && o.meanZ >= STRONG_Z) ||
  (o.support >= 1 && o.meanZ >= 1.5 * STRONG_Z);

/**
 * A moving picture must fit its placed moments better than a moment or two
 * away (R²): a wrong place fits about as well anywhere. Measured: right
 * places +0.0008 to +0.0015 on a nearly still stage (few people moving),
 * +0.02 filmed, +0.13 to +0.4 with lots of movement; wrong places −0.002
 * to −0.008 (filmed gym leak placed in another rehearsal).
 */
const PICTURE_MIN_MARGIN = 0.0005;

const pictureFits = (a: Analysis) =>
  a.picture.fit >= PICTURE_MIN_FIT &&
  (!a.picture.moving || a.picture.margin >= PICTURE_MIN_MARGIN);

/**
 * Sure of a place without the mark: the picture fits there and the sound
 * placed it clearly, or the picture's movement placed 30 s or more of it in
 * one stretch (a wrong video gives at most short, scattered matches).
 */
const placedSurely = (t: { option: PlaceOption; analysis: Analysis }) =>
  pictureFits(t.analysis) &&
  (t.option.by === "sound"
    ? isStrong(t.option)
    : biggestPart(t.option) >= 3 && isStrong(t.option));

/** Candidates of a video (its playbacks and viewers) from the logs. */
async function candidatesOf(
  sql: Sql,
  video: VideoRow,
  coded: (code: string) => number[],
): Promise<Omit<Scored, "best">> {
  const { playbacks, served } = await candidatesFor(sql, video);
  const valid = playbacks.filter((p) => CODE.test(p.code));
  const playbackCandidates: Candidate[] = valid.map((p) => ({
    key: p.id,
    codedOf: () => [coded(p.code)],
  }));
  const usernames = [...new Set(valid.map((p) => p.username))];
  const viewerCandidates: Candidate[] = usernames.map((username) => {
    const own = [
      ...new Set(
        valid.filter((p) => p.username === username).map((p) => p.code),
      ),
    ];
    const pieces = served.get(username);
    return {
      key: username,
      // The codes logged for that piece; all of theirs where none was.
      codedOf: (piece) =>
        [...(pieces?.get(piece) ?? own)].map((code) => coded(code)),
    };
  });
  return { playbacks: valid, served, viewerCandidates, playbackCandidates };
}

/** The leak checked: which video, which viewer and playback. */
export async function analyzeLeak(options: {
  sql: Sql;
  storage: string;
  master: Buffer;
  file: string;
  videoId: string | null;
  progress?: Progress;
  signal?: AbortSignal;
}): Promise<ForensicResult> {
  const { sql, storage, master, file, progress, signal } = options;
  const videoId =
    options.videoId && isVideoId(options.videoId) ? options.videoId : null;
  progress?.("流出ファイルを読み込み中");
  const info = await probeLeak(file, signal);
  const leak = await readLeak(file, info, signal);
  const sound = await readLeakSound(file, info, signal);
  const notes: string[] = [];
  const empty: ForensicResult = {
    version: 1,
    leak: {
      durationSeconds: info.durationSeconds,
      width: info.width,
      height: info.height,
      analysedSeconds: leak.frames.at(-1)?.time ?? 0,
    },
    videosTried: 0,
    video: null,
    geometry: null,
    pieces: 0,
    frames: 0,
    candidates: 0,
    verdict: "none",
    viewers: [],
    playbacks: [],
    blind: { code: null, agreement: 0, bitsSeen: 0, playback: null },
    notes,
  };
  if (info.durationSeconds > leak.frames.length / 5 + 30) {
    notes.push(
      `長いファイルなので最初の ${Math.round(empty.leak.analysedSeconds / 60)} 分だけを調べました`,
    );
  }

  const videos = await readyVideos(sql, videoId);
  empty.videosTried = videos.length;
  const sources = videos.map((v) => sourceOf(storage, master, v));
  const unreadable = new Set<string>();
  const markUnreadable = (i: number, error: unknown) => {
    if (signal?.aborted) throw error;
    if (!unreadable.has(videos[i].id)) {
      unreadable.add(videos[i].id);
      notes.push(`「${videos[i].title}」を読み込めませんでした`);
    }
  };
  const starts = new Map<string, number>();
  const startOf = async (source: StoredSource) => {
    let s = starts.get(source.mediaId);
    if (s === undefined) {
      s = await timingStart(source, signal);
      starts.set(source.mediaId, s);
    }
    return s;
  };

  const optionsFrom = (
    placements: Placement[],
    hypotheses: Hypothesis[],
    windows: Window[],
    series: Series,
    indexOf: (i: number) => number,
    by: PlaceOption["by"],
  ): PlaceOption[] => {
    const out: PlaceOption[] = [];
    for (const p of placements) {
      const all = [
        p,
        ...p.alternatives.map((a) =>
          alternativePlacement(series, windows, p, a, hypotheses),
        ),
      ];
      for (const q of all) {
        const i = indexOf(q.video);
        out.push({
          video: videos[i],
          source: sources[i],
          windows: q.windows,
          by,
          support: q.support,
          meanZ: q.meanZ,
          lookalikes: all.length - 1,
        });
      }
    }
    return out;
  };

  // Codes' payloads, computed once per check.
  const payloads = new Map<string, number[]>();
  const coded = (code: string) => {
    let c = payloads.get(code);
    if (!c) {
      c = encodePayload(code);
      payloads.set(code, c);
    }
    return c;
  };
  const key = markKey(master);
  const candidateCache = new Map<string, Omit<Scored, "best">>();

  const tried: Tried[] = [];
  /** `b` puts every moment `a` places (by its own windows) where `a` does. */
  const sameAs = (a: PlaceOption, b: PlaceOption) =>
    a.video.id === b.video.id &&
    a.windows
      .filter((w) => w.supported)
      .every((w) => {
        const mid = (w.leakFrom + w.leakTo) / 2;
        const t = storedTimeOf(b.windows, mid);
        return t !== null && Math.abs(t - (mid + w.offset)) < 1;
      });
  /** Measure each new place (on the leak's first minute) and score it. */
  const screen = async (list: PlaceOption[]) => {
    const limit = tried.length + MAX_TRIED;
    for (const option of list) {
      if (tried.length >= limit) return;
      // The same place again (each covers what the other places); one
      // that places more of the leak is measured too.
      if (
        tried.some((t) => sameAs(t.option, option) && sameAs(option, t.option))
      ) {
        continue;
      }
      if (signal?.aborted) throw new Error("stopped");
      progress?.(`透かしを測定中（候補 ${tried.length + 1}）`);
      let analysis: Analysis | null = null;
      let start = 0;
      try {
        start = await startOf(option.source);
        analysis = await measureLeak({
          source: option.source,
          leak,
          windows: option.windows,
          start,
          maxSeconds: SCREEN_SECONDS,
          signal,
        });
      } catch (error) {
        markUnreadable(videos.indexOf(option.video), error);
      }
      if (!analysis) continue;
      let base = candidateCache.get(option.video.id);
      if (!base) {
        base = await candidatesOf(sql, option.video, coded);
        candidateCache.set(option.video.id, base);
      }
      const signsOf = signsCache((piece) =>
        pieceSigns(key, option.video.id, piece),
      );
      const scores = scoreCandidates(analysis.pieces, signsOf, [
        ...base.viewerCandidates,
        ...base.playbackCandidates,
      ]);
      tried.push({
        option,
        start,
        analysis,
        scored: { ...base, best: scores[0]?.p ?? 1 },
        screened: true,
      });
    }
  };
  const settled = () =>
    tried.some(
      (t) =>
        t.scored.best <= MATCH_P / 1000 ||
        // The same footage in other videos was measured too (the sound's
        // alternatives); the picture can't tell copies apart either.
        placedSurely(t),
    );

  // 1. The sound, when the leak has any.
  if (sound) {
    progress?.("音で照合中");
    const usable: number[] = [];
    const series: Series[] = [];
    for (const [i, source] of sources.entries()) {
      if (signal?.aborted) throw new Error("stopped");
      const entry = cachedIndex(source);
      if (entry.sound === undefined) {
        try {
          entry.sound = await storedSoundIndex(source, signal);
          trimIndexCache(source);
        } catch (error) {
          markUnreadable(i, error);
          continue;
        }
      }
      if (entry.sound) {
        usable.push(i);
        series.push(entry.sound);
      }
    }
    const found = findPlacements(sound.coarse, series);
    const options = optionsFrom(
      found.placements,
      found.hypotheses,
      found.windows,
      sound.coarse,
      (v) => usable[v],
      "sound",
    );
    // Each place's offsets to the 20 ms of the 50 Hz sound.
    for (const o of options) {
      if (signal?.aborted) throw new Error("stopped");
      await refineBySound(o, sound, signal).catch((error: unknown) => {
        if (signal?.aborted) throw error;
      });
    }
    await screen(options);
  }

  // 2. The picture's movement: without sound, or when the sound found
  // nothing sure (another soundtrack, a song played twice, silence).
  if (!settled()) {
    progress?.("映像の動きで照合中");
    const series: Series[] = [];
    const usable: number[] = [];
    // This check's own references: the cache may drop one while the next
    // is built, and the refinement below still needs it.
    const pictures = new Map<number, NonNullable<CachedIndex["picture"]>>();
    for (const [i, source] of sources.entries()) {
      if (signal?.aborted) throw new Error("stopped");
      progress?.(`映像の動きで照合中（${i + 1}/${sources.length}）`);
      const entry = cachedIndex(source);
      if (!entry.picture) {
        try {
          entry.picture = await storedPictureIndex(source, signal);
          trimIndexCache(source);
        } catch (error) {
          markUnreadable(i, error);
          continue;
        }
      }
      usable.push(i);
      series.push(entry.picture.coarse);
      pictures.set(i, entry.picture);
    }
    // Each framing the leak is read in (all of it, or a centred part);
    // their places best first.
    const coarse = leak.coarse.map((c) => ({
      series: c,
      ...findPlacements(c, series),
    }));
    // The coarse places' videos, each searched again on a grid over its
    // own picture (the leak seen through that video's warp): the moving
    // performers place it to a tenth of a second, and a video whose
    // picture this isn't fits nowhere.
    const order: number[] = [];
    const firstWindows = new Map<number, Alignment[]>();
    const consider = (video: number, windows: Alignment[]) => {
      if (order.includes(video) || order.length >= MAX_TRIED) return;
      order.push(video);
      firstWindows.set(video, windows);
    };
    const placed = coarse
      .flatMap((c) => c.placements.map((p) => ({ c, p })))
      .sort((a, b) => b.p.support - a.p.support || b.p.meanZ - a.p.meanZ);
    for (const { c, p } of placed) {
      consider(p.video, p.windows);
      for (const a of p.alternatives) {
        consider(
          a.video,
          alternativePlacement(c.series, c.windows, p, a, c.hypotheses).windows,
        );
      }
    }
    // Videos with a decent single window too (a short or very still leak).
    for (const h of coarse
      .flatMap((c) => c.hypotheses)
      .sort((a, b) => Math.max(...b.z) - Math.max(...a.z))) {
      consider(h.video, [
        {
          leakFrom: 0,
          leakTo: Infinity,
          offset: h.offset,
          supported: true,
          corr: Math.max(...h.corr),
          z: Math.max(...h.z),
        },
      ]);
    }
    const refined: PlaceOption[] = [];
    for (const v of order) {
      if (signal?.aborted) throw new Error("stopped");
      const i = usable[v];
      const picture = pictures.get(i);
      if (!picture) continue;
      let warp: Awaited<ReturnType<typeof placementWarp>> = null;
      try {
        warp = await placementWarp({
          source: sources[i],
          leak,
          windows: firstWindows.get(v) ?? [],
          start: await startOf(sources[i]),
          signal,
        });
      } catch (error) {
        markUnreadable(i, error);
      }
      if (!warp) continue;
      const registered = leakRegistered(leak, warp.warp);
      const fine = findPlacements(registered, [picture.registered]);
      refined.push(
        ...optionsFrom(
          fine.placements,
          fine.hypotheses,
          fine.windows,
          registered,
          () => i,
          "picture",
        ).map((o) => ({ ...o, warpCost: warp.cost })),
      );
    }
    // One long stretch in a picture the leak's frames fit first.
    refined.sort(
      (a, b) =>
        biggestPart(b) - biggestPart(a) ||
        (a.warpCost ?? 0) - (b.warpCost ?? 0) ||
        b.meanZ - a.meanZ,
    );
    await screen(refined);
  }

  if (tried.length === 0) {
    notes.push(
      videoId
        ? "指定した動画のどこにも合いませんでした。動画を指定せずに試してください"
        : "動画・時間を特定できません（どの動画とも音・映像の動きが合いませんでした。短すぎる、ずっと止まっている、別の動画など）",
    );
    return empty;
  }

  // Every place measured counts: the chance of a wrong match is over all
  // of their candidates.
  const total = tried.reduce(
    (s, t) =>
      s + t.scored.viewerCandidates.length + t.scored.playbackCandidates.length,
    0,
  );
  // The place: the one whose mark names someone best, if any names anyone
  // at all; else the one the sound or picture found best.
  const byMark = [...tried].sort((a, b) => a.scored.best - b.scored.best)[0];
  const named = falseMatchBound(byMark.scored.best, total) <= HINT_P;
  const ranked = [...tried].sort(
    (a, b) =>
      Number(placedSurely(b)) - Number(placedSurely(a)) ||
      Number(pictureFits(b.analysis)) - Number(pictureFits(a.analysis)) ||
      biggestPart(b.option) - biggestPart(a.option) ||
      b.option.meanZ - a.option.meanZ,
  );
  let chosen = named ? byMark : ranked[0];

  // Measure the whole leak there (screening saw its first minute).
  const covered = leak.frames.filter(
    (f) => storedTimeOf(chosen.option.windows, f.time) !== null,
  );
  const coveredSeconds =
    covered.length > 0 ? covered.at(-1)!.time - covered[0].time : 0;
  if (coveredSeconds > SCREEN_SECONDS) {
    // A failure here keeps the first minute's measurement.
    try {
      const full = await measureLeak({
        source: chosen.option.source,
        leak,
        windows: chosen.option.windows,
        start: chosen.start,
        warp: { warp: chosen.analysis.warp, cost: chosen.analysis.warpCost },
        progress,
        signal,
      });
      if (full) chosen = { ...chosen, analysis: full, screened: false };
    } catch (error) {
      if (signal?.aborted) throw error;
      markUnreadable(videos.indexOf(chosen.option.video), error);
    }
  }
  const { option, analysis, start } = chosen;
  const best = option.video;

  if (analysis.pieces.length === 0) {
    notes.push(
      "動画は分かりましたが、透かしを測れるフレームがありませんでした",
    );
  }
  const clips = await sql<
    {
      id: string;
      title: string;
      clip_start_seconds: number;
      clip_end_seconds: number;
    }[]
  >`
    select id, title, clip_start_seconds, clip_end_seconds from videos
    where source_video_id = ${best.id}
      and clip_start_seconds <= ${analysis.storedTo - start}
      and clip_end_seconds >= ${analysis.storedFrom - start}
    order by clip_start_seconds`;

  progress?.("視聴記録と照合中");
  const signsOf = signsCache((piece) => pieceSigns(key, best.id, piece));
  const {
    playbacks: validPlaybacks,
    served,
    viewerCandidates,
    playbackCandidates,
  } = chosen.scored;
  // No measured piece: nothing to say about anyone.
  const measured = analysis.pieces.length > 0;
  const viewerScores = measured
    ? scoreCandidates(analysis.pieces, signsOf, viewerCandidates, total)
    : [];
  const playbackScores = measured
    ? scoreCandidates(analysis.pieces, signsOf, playbackCandidates, total)
    : [];
  const blind = blindDecode(analysis.pieces, signsOf);
  // Only a playback of this video or its clips; codes aren't unique, and
  // two playbacks with the decoded code means it can't be said which.
  const sameCode = blind.code
    ? validPlaybacks.filter((p) => p.code === blind.code)
    : [];
  const blindPlayback = sameCode.length === 1 ? sameCode[0] : null;
  if (sameCode.length > 1) {
    notes.push(
      `直接読み取ったコード ${blind.code} の視聴が ${sameCode.length} 件あり、どれかは決められません`,
    );
  }
  const bestViewer = viewerScores[0] ?? null;
  // The leak must also tell the best viewer from any other who fits: on
  // a short excerpt two codes may agree on every bit seen.
  let rivalP = 0;
  let rival: string | null = null;
  if (bestViewer) {
    const others = viewerCandidates.filter((c) => c.key !== bestViewer.key);
    const closest = closestRival(
      analysis.pieces,
      signsOf,
      viewerCandidates.find((c) => c.key === bestViewer.key)!.codedOf,
      others.map((c) => c.codedOf),
      total,
    );
    rivalP = closest.p;
    rival = closest.index === null ? null : others[closest.index].key;
  }
  const verdict = verdictOf(
    bestViewer,
    total,
    blind.code !== null ? blind.agreement : null,
    rivalP,
  );
  if (bestViewer && rival && rivalP > HINT_P) {
    notes.push(
      `この部分だけでは ${bestViewer.key} と ${rival} を区別できません（もっと長い部分があれば確定できます）`,
    );
  }
  if (verdict === "other-code") {
    notes.push(
      blind.code
        ? `透かしから読めたコードは ${blind.code} で、記録のどの視聴とも違います`
        : "透かしは強く出ていますが、記録のどの視聴の模様とも合いません",
    );
  }
  if (viewerCandidates.length + playbackCandidates.length === 0) {
    notes.push("この動画の視聴記録がありません（30 日で消えます）");
  }

  // How surely the place is known.
  const confirmedByMark = verdict === "match";
  const others = tried.filter((t) => t !== chosen);
  // Another place counts against this one only where it explains the same
  // part of the leak (a cut-together leak's other part is no rival).
  const lookalike = others.filter(
    (t) =>
      sharesLeak(t.option, option) &&
      pictureFits(t.analysis) &&
      t.option.support >= option.support * 0.8 &&
      !sameAs(t.option, option) &&
      !sameAs(option, t.option),
  );
  const sure =
    confirmedByMark ||
    (placedSurely({ option, analysis }) && lookalike.length === 0);
  if (!pictureFits(analysis)) {
    notes.push(
      analysis.picture.fit < PICTURE_MIN_FIT
        ? `${option.by === "sound" ? "音" : "映像の動き"}では「${best.title}」の位置ですが、映像がよく合いません（別の映像に差し替えられた、画質がとても悪いなど）`
        : "映像の動きはこの時間より少し前後の方が合います。時間合わせが不確かです",
    );
  }
  if (!sure && lookalike.length > 0 && !confirmedByMark) {
    const names = [
      ...new Set(lookalike.map((t) => `「${t.option.video.title}」`)),
    ].join("");
    notes.push(
      `同じような映像・音が ${names} にもあり、どれかは透かしでも決まりませんでした`,
    );
  } else if (!sure && !confirmedByMark) {
    notes.push("時間合わせが不確かです（手がかりが少ない部分です）");
  }
  if (analysis.picture.frozenSeconds > 0) {
    notes.push(
      `止まった画面の部分（約 ${analysis.picture.frozenSeconds} 秒）は測っていません`,
    );
  }
  // One row per other video (its earliest place), for the same footage.
  const otherVideos = tried
    .filter(
      (t) =>
        t.option.video.id !== best.id &&
        sharesLeak(t.option, option) &&
        pictureFits(t.analysis),
    )
    .map((t) => ({
      id: t.option.video.id,
      title: t.option.video.title,
      from: t.analysis.storedFrom - t.start,
      to: t.analysis.storedTo - t.start,
    }))
    .sort((a, b) => a.from - b.from)
    .filter((l, i, all) => all.findIndex((x) => x.id === l.id) === i);

  const piecesSeen = new Set(analysis.pieces.map((p) => p.piece));
  const viewers: ScoredViewer[] = viewerScores.slice(0, 5).map((s) => ({
    username: s.key,
    z: s.z,
    falseMatch: s.falseMatch,
    agreement: s.agreement,
    footageSeconds: s.footageSeconds,
    codes: [
      ...new Set(
        [...(served.get(s.key)?.entries() ?? [])]
          .filter(([piece]) => piecesSeen.has(piece))
          .flatMap(([, set]) => [...set]),
      ),
    ].sort(),
  }));
  const byId = new Map(validPlaybacks.map((p) => [p.id, p]));
  const scoredPlaybacks: ScoredPlayback[] = playbackScores
    .slice(0, 10)
    .flatMap((s) => {
      const p = byId.get(s.key);
      if (!p) return [];
      return [
        {
          id: p.id,
          username: p.username,
          code: p.code,
          createdAt: p.created_at.toISOString(),
          title: p.video_title,
          clip:
            p.clip_start_seconds !== null && p.clip_end_seconds !== null
              ? { start: p.clip_start_seconds, end: p.clip_end_seconds }
              : null,
          z: s.z,
          falseMatch: s.falseMatch,
          agreement: s.agreement,
          footageSeconds: s.footageSeconds,
        },
      ];
    });
  const supported = option.windows.filter((w) => w.supported);
  const [a, b, , d, e, , g, h] = analysis.warp;
  return {
    ...empty,
    video: {
      id: best.id,
      title: best.title,
      from: analysis.pieces.length > 0 ? analysis.storedFrom - start : null,
      to: analysis.pieces.length > 0 ? analysis.storedTo - start : null,
      leakFrom: analysis.pieces.length > 0 ? analysis.leakFrom : null,
      leakTo: analysis.pieces.length > 0 ? analysis.leakTo : null,
      alignment: {
        corr:
          supported.reduce((s, w) => s + w.corr, 0) /
          Math.max(1, supported.length),
        z: option.meanZ,
      },
      placement: {
        by: option.by,
        sure,
        confirmedByMark,
        pictureFit: analysis.picture.fit,
        placesTried: tried.length,
      },
      lookalikes: otherVideos,
      clips: clips.map((clip) => ({
        id: clip.id,
        title: clip.title,
        start: clip.clip_start_seconds,
        end: clip.clip_end_seconds,
      })),
    },
    geometry: {
      scaleX: 1 + a,
      scaleY: 1 + e,
      tilted: Math.abs(b) + Math.abs(d) + Math.abs(g) + Math.abs(h) > 0.05,
    },
    pieces: analysis.pieces.length,
    frames: analysis.frames,
    candidates: total,
    verdict,
    viewers,
    playbacks: scoredPlaybacks,
    blind: {
      code: blind.code,
      agreement: blind.agreement,
      bitsSeen: blind.bitsSeen,
      playback: blindPlayback
        ? {
            id: blindPlayback.id,
            username: blindPlayback.username,
            createdAt: blindPlayback.created_at.toISOString(),
          }
        : null,
    },
    notes,
  };
}

/**
 * A sound placement's offsets to ~20 ms: the 50 Hz sound of the stored
 * stretch it covers, decoded now, against the leak's.
 */
async function refineBySound(
  option: PlaceOption,
  sound: LeakSound,
  signal?: AbortSignal,
): Promise<void> {
  const { source } = option;
  const supported = option.windows.filter((w) => w.supported);
  if (supported.length === 0) return;
  const start = await timingStart(source, signal);
  const starts = pieceStarts(source.segmentSeconds);
  const pieceAt = (t: number) => {
    let i = 0;
    while (i + 1 < starts.length && start + starts[i + 1] <= t) i++;
    return i;
  };
  const from = pieceAt(
    Math.min(...supported.map((w) => w.leakFrom + w.offset)) - 2,
  );
  const to = pieceAt(
    Math.max(...supported.map((w) => w.leakTo + w.offset)) + 2,
  );
  const bands = await storedSound(source, from, to, signal);
  if (!bands) return;
  const whole = audioFeatures(bands);
  for (const w of option.windows) {
    if (!w.supported) continue;
    const r = refineOffset(
      sound.fine,
      whole,
      w.offset,
      w.leakFrom,
      w.leakTo,
      0.15,
    );
    if (r) w.offset = r.offset;
  }
  // A window filling a gap takes its nearest refined neighbour's offset.
  for (const w of option.windows) {
    if (w.supported) continue;
    let nearest: Alignment | null = null;
    for (const x of supported) {
      if (
        !nearest ||
        Math.abs(x.leakFrom - w.leakFrom) <
          Math.abs(nearest.leakFrom - w.leakFrom)
      ) {
        nearest = x;
      }
    }
    if (nearest && Math.abs(nearest.offset - w.offset) < 1)
      w.offset = nearest.offset;
  }
}

/* ─────────────────────────── the queue ─────────────────────────── */

export type ForensicJob = { id: string; videoId: string | null };

/** Take the oldest queued check; null when there is none. */
export async function claimForensicJob(sql: Sql): Promise<ForensicJob | null> {
  const rows = await sql<{ id: string; video_id: string | null }[]>`
    update forensic_jobs set status = 'running', started_at = now(),
      updated_at = now(), stage = '開始'
    where id = (
      select id from forensic_jobs where status = 'queued'
      order by updated_at for update skip locked limit 1)
    returning id, video_id`;
  const row = rows[0];
  return row ? { id: row.id, videoId: row.video_id } : null;
}

/**
 * Run one claimed check and store what it found (or why it failed); the
 * leaked file is deleted either way. A stop (`signal`) puts it back in the
 * queue instead, file kept.
 */
export async function runForensicJob(options: {
  sql: Sql;
  storage: string;
  master: Buffer;
  job: ForensicJob;
  signal: AbortSignal;
}): Promise<"done" | "failed" | "requeued"> {
  const { sql, storage, master, job, signal } = options;
  const file = forensicPath(storage, job.id);
  let lastStage = "";
  const progress = (stage: string) => {
    if (stage === lastStage) return;
    lastStage = stage;
    sql`update forensic_jobs set stage = ${stage.slice(0, 100)},
          updated_at = now() where id = ${job.id}`.catch(() => {});
  };
  let result: ForensicResult;
  try {
    result = await analyzeLeak({
      sql,
      storage,
      master,
      file,
      videoId: job.videoId,
      progress,
      signal,
    });
  } catch (error) {
    if (signal.aborted) {
      await sql`
        update forensic_jobs set status = 'queued', stage = null,
          started_at = null, updated_at = now()
        where id = ${job.id} and status = 'running'`;
      return "requeued";
    }
    const message = (error as Error).message.slice(-500);
    await sql`
      update forensic_jobs set status = 'failed', error = ${message},
        stage = null, finished_at = now(), updated_at = now()
      where id = ${job.id}`;
    await removeLeak(file, job.id);
    return "failed";
  }
  await sql`
    update forensic_jobs set status = 'done', result = ${sql.json(result)},
      stage = null, error = null, finished_at = now(), updated_at = now()
    where id = ${job.id}`;
  await removeLeak(file, job.id);
  return "done";
}

/**
 * Delete a checked leak. A failure is logged and leaves the check as it is
 * (its result stays); housekeeping (purgeForensic) removes the file later,
 * as no live check owns it any more.
 */
async function removeLeak(file: string, id: string): Promise<void> {
  try {
    await rm(file, { force: true });
  } catch (error) {
    console.error(
      JSON.stringify({
        at: new Date().toISOString(),
        message: "could not delete a checked leak; housekeeping retries",
        id,
        error: (error as Error).message,
      }),
    );
  }
}

/**
 * Put checks left `running` back in the queue: at startup every one (only
 * one worker runs, so none is really running), and later any one this
 * worker isn't running (its outcome could not be stored, e.g. the database
 * was away). Only rows still `running`, so a stored result is never redone,
 * and (later) only ones started `minAgeSeconds` ago, so a check claimed
 * just as this runs is left alone.
 */
export async function recoverForensicJobs(
  sql: Sql,
  minAgeSeconds = 0,
): Promise<number> {
  const rows = await sql`
    update forensic_jobs set status = 'queued', stage = null,
      started_at = null, updated_at = now()
    where status = 'running'
      and coalesce(started_at, updated_at)
        <= now() - make_interval(secs => ${minAgeSeconds})
    returning id`;
  return rows.length;
}

/**
 * Housekeeping: checks older than FORENSIC_DAYS go, uploads abandoned for a
 * day go, and so does any file in forensic/ without a live row (after an
 * hour's grace, for a row being created).
 */
export async function purgeForensic(
  sql: Sql,
  storage: string,
): Promise<{ jobs: number; files: number }> {
  const old = await sql<{ id: string }[]>`
    delete from forensic_jobs
    where created_at < now() - make_interval(days => ${FORENSIC_DAYS})
      or (status = 'uploading'
        and updated_at < now() - make_interval(secs => ${ABANDONED_MS / 1000}))
    returning id`;
  let files = 0;
  for (const { id } of old) {
    await rm(forensicPath(storage, id), { force: true });
    files++;
  }
  let names: string[] = [];
  try {
    names = await readdir(forensicDir(storage));
  } catch {
    return { jobs: old.length, files };
  }
  const ids = names
    .filter((n) => n.endsWith(".part"))
    .map((n) => n.slice(0, -".part".length))
    .filter(isVideoId);
  const live = new Set(
    ids.length === 0
      ? []
      : (
          await sql<{ id: string }[]>`
            select id from forensic_jobs
            where status in ('uploading', 'queued', 'running')
              and id in ${sql(ids)}`
        ).map((r) => r.id),
  );
  for (const id of ids) {
    if (live.has(id)) continue;
    const file = forensicPath(storage, id);
    try {
      const info = await stat(file);
      if (Date.now() - info.mtimeMs < 60 * 60 * 1000) continue;
    } catch {
      continue;
    }
    await rm(file, { force: true });
    files++;
  }
  return { jobs: old.length, files };
}
