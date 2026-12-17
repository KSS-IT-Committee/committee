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
  bestShift,
  blindDecode,
  HINT_P,
  preferenceOver,
  SIGNAL_RATE,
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
  type Candidate,
  measureLeak,
  originalSignal,
  probeLeak,
  type Progress,
  readLeak,
  scoreCandidates,
  type StoredSource,
  timingStart,
} from "./forensic.ts";

/** A video the leak is placed in only when its time fit stands out this much. */
const ALIGN_MIN_Z = 8;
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

  // Which video: the one whose time signal the leak fits best.
  const videos = await readyVideos(sql, videoId);
  empty.videosTried = videos.length;
  let best: {
    video: VideoRow;
    source: StoredSource;
    signal: Awaited<ReturnType<typeof originalSignal>>;
    corr: number;
    z: number;
  } | null = null;
  for (const [i, video] of videos.entries()) {
    if (signal?.aborted) throw new Error("stopped");
    progress?.(`元動画と照合中（${i + 1}/${videos.length}）`);
    const source = sourceOf(storage, master, video);
    let original;
    try {
      original = await originalSignal(source, signal);
    } catch (error) {
      if (signal?.aborted) throw error;
      notes.push(`「${video.title}」を読み込めませんでした`);
      continue;
    }
    const fit = bestShift(leak.signal, original, 5 * SIGNAL_RATE);
    if (!fit) continue;
    if (!best || fit.z > best.z) {
      best = { video, source, signal: original, corr: fit.corr, z: fit.z };
    }
  }
  if (!best || best.z < ALIGN_MIN_Z) {
    notes.push(
      videoId
        ? "指定した動画と時間の流れが合いませんでした。動画を指定せずに試してください"
        : "どの動画とも時間の流れが合いませんでした（短すぎる、静止画が多い、別の動画など）",
    );
    return empty;
  }

  progress?.("透かしを測定中");
  const start = await timingStart(best.source, signal);
  const analysis = await measureLeak({
    source: best.source,
    leak,
    original: best.signal,
    start,
    progress,
    signal,
  });
  if (!analysis || analysis.pieces.length === 0) {
    notes.push(
      "動画は分かりましたが、透かしを測れるフレームがありませんでした",
    );
    // The video is known; where in it was never measured.
    return {
      ...empty,
      video: {
        id: best.video.id,
        title: best.video.title,
        from: null,
        to: null,
        leakFrom: null,
        leakTo: null,
        alignment: { corr: best.corr, z: best.z },
        clips: [],
      },
      frames: analysis?.frames ?? 0,
    };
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
    where source_video_id = ${best.video.id}
      and clip_start_seconds <= ${analysis.storedTo - start}
      and clip_end_seconds >= ${analysis.storedFrom - start}
    order by clip_start_seconds`;

  progress?.("視聴記録と照合中");
  const key = markKey(master);
  const signsOf = signsCache((piece) => pieceSigns(key, best.video.id, piece));
  const { playbacks, served } = await candidatesFor(sql, best.video);
  const codes = new Map<string, number[]>();
  const coded = (code: string) => {
    let c = codes.get(code);
    if (!c) {
      c = encodePayload(code);
      codes.set(code, c);
    }
    return c;
  };
  const validPlaybacks = playbacks.filter((p) => CODE.test(p.code));
  const playbackCandidates: Candidate[] = validPlaybacks.map((p) => ({
    key: p.id,
    codedOf: () => [coded(p.code)],
  }));
  const usernames = [...new Set(validPlaybacks.map((p) => p.username))];
  const viewerCandidates: Candidate[] = usernames.map((username) => {
    const own = [
      ...new Set(
        validPlaybacks
          .filter((p) => p.username === username)
          .map((p) => p.code),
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
  const total = playbackCandidates.length + viewerCandidates.length;
  const viewerScores = scoreCandidates(
    analysis.pieces,
    signsOf,
    viewerCandidates,
    total,
  );
  const playbackScores = scoreCandidates(
    analysis.pieces,
    signsOf,
    playbackCandidates,
    total,
  );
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
    const codedOf = new Map(viewerCandidates.map((c) => [c.key, c.codedOf]));
    for (const other of viewerScores.slice(1)) {
      if (other.falseMatch > HINT_P) continue;
      const p = preferenceOver(
        analysis.pieces,
        signsOf,
        codedOf.get(bestViewer.key)!,
        codedOf.get(other.key)!,
      );
      if (p > rivalP) {
        rivalP = p;
        rival = other.key;
      }
    }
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
  if (total === 0) {
    notes.push("この動画の視聴記録がありません（30 日で消えます）");
  }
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
  const [a, b, , d, e, , g, h] = analysis.warp;
  return {
    ...empty,
    video: {
      id: best.video.id,
      title: best.video.title,
      from: analysis.storedFrom - start,
      to: analysis.storedTo - start,
      leakFrom: analysis.leakFrom,
      leakTo: analysis.leakTo,
      alignment: { corr: best.corr, z: best.z },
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
