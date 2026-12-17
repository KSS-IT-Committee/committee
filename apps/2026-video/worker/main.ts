/**
 * The conversion worker (docs/design.md, "Conversion worker"). A long-running
 * process in its own container: it takes uploaded videos from the `videos`
 * table one at a time, converts them to 480p/720p/1080p ~4 s MPEG-TS pieces
 * with ffmpeg, encrypts each piece, stores them under VIDEO_STORAGE_DIR and
 * marks the video ready. Every 10 minutes it also deletes viewing logs older
 * than 30 days and keeps the per-viewer cache under budget
 * (worker/housekeeping.ts), and every 20 s it checks the viewing log for
 * suspicious patterns, raising warnings and blocks (worker/alerts.ts). Run
 * with Node's TypeScript type stripping:
 *
 *   node worker/main.ts
 *
 * Env: VIDEO_DATABASE_URL, VIDEO_STORAGE_DIR, VIDEO_MASTER_KEY, optionally
 * VIDEO_WORKER_THREADS, VIDEO_CACHE_BYTES (default 25 GB),
 * DISCORD_WEBHOOK_URL (warnings to Discord; not sent when unset) and
 * VIDEO_PUBLIC_ORIGIN (e.g. https://video.kss-it.com, for links in them).
 */

import { type ChildProcess, spawn } from "node:child_process";
import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";

import postgres from "postgres";

import {
  encryptSegment,
  newDataKey,
  parseMasterKey,
  segmentAad,
  wrapDataKey,
} from "../lib/video-crypto.ts";
import {
  partialVideoPath,
  segmentName,
  type StoredRendition,
  uploadPath,
  videoPath,
  videosDir,
  workPath,
  workRoot,
} from "../lib/video-layout.ts";
import { purgeAlerts, runDetection, sendNotifications } from "./alerts.ts";
import {
  claimForensicJob,
  purgeForensic,
  recoverForensicJobs,
  runForensicJob,
} from "./forensic-jobs.ts";
import {
  DEFAULT_CACHE_BYTES,
  LOG_DAYS,
  purgeLogs,
  tidyCache,
} from "./housekeeping.ts";
import {
  chooseRenditions,
  ffmpegArgs,
  type Probe,
  readProbe,
  readSegmentList,
} from "./plan.ts";

const POLL_MS = 5_000;
const MAX_ATTEMPTS = 3;
// Threads per decoder/encoder; match the container's CPU limit.
const THREADS = Math.max(1, Number(process.env.VIDEO_WORKER_THREADS) || 2);
const STDERR_TAIL = 2_000;
const HOUSEKEEPING_MS = 10 * 60 * 1000;
const CACHE_BUDGET =
  Number(process.env.VIDEO_CACHE_BYTES) > 0
    ? Number(process.env.VIDEO_CACHE_BYTES)
    : DEFAULT_CACHE_BYTES;
/** Warnings and blocks: how often the viewing log is checked (alerts.ts). */
const DETECT_MS = timerMs(process.env.VIDEO_DETECT_MS, 20_000);
/** How often due Discord messages are sent (alerts.ts, notify.ts). */
const NOTIFY_MS = 10_000;

/**
 * A timer interval from the env: a whole number of ms from 1 s up to the
 * largest delay Node's timers take (larger ones fire after 1 ms), else
 * `fallback`.
 */
function timerMs(value: string | undefined, fallback: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 1_000 && n <= 2_147_483_647 ? n : fallback;
}
/** Discord (notify.ts); unset in PR previews and local runs: not sent. */
const DISCORD_WEBHOOK = process.env.DISCORD_WEBHOOK_URL?.trim() || null;
/** The app's public origin, for links in Discord messages (optional). */
const PUBLIC_ORIGIN = publicOrigin(process.env.VIDEO_PUBLIC_ORIGIN);

function publicOrigin(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return /^https?:$/.test(url.protocol) ? url.origin : null;
  } catch {
    return null;
  }
}

/** A failure retrying won't fix (the file isn't a usable video). */
class NotAVideo extends Error {}
/** The video was deleted (or changed state) while being converted. */
class Gone extends Error {}

function log(message: string, extra: Record<string, unknown> = {}): void {
  console.log(
    JSON.stringify({ at: new Date().toISOString(), message, ...extra }),
  );
}

function env(name: string): string {
  const value = process.env[name];
  if (!value) {
    console.error(`video-worker: ${name} is not set`);
    process.exit(1);
  }
  return value;
}

// Everything the worker (and ffmpeg, which inherits this) creates is private
// to its user: folders 0700, files 0600, as the app's uploads are.
process.umask(0o077);

const storage = path.resolve(env("VIDEO_STORAGE_DIR"));
let master: Buffer;
try {
  master = parseMasterKey(process.env.VIDEO_MASTER_KEY);
} catch (error) {
  console.error(`video-worker: ${(error as Error).message}`);
  process.exit(1);
}
const sql = postgres(env("VIDEO_DATABASE_URL"), { max: 2 });

let stopping = false;
let current: { id: string; child: ChildProcess | null } | null = null;
let wake: (() => void) | null = null;
/** Stops a running leak check (worker/forensic-jobs.ts) on shutdown. */
let forensicStop: AbortController | null = null;
/** A leak check is being claimed or run (housekeeping leaves `running` alone). */
let forensicBusy = false;

function sleep(ms: number): Promise<void> {
  return new Promise((done) => {
    const timer = setTimeout(done, ms);
    wake = () => {
      clearTimeout(timer);
      done();
    };
  });
}

/** Run a program; resolves with stdout, rejects with stderr's tail. */
function run(
  command: string,
  args: string[],
  onSpawn?: (child: ChildProcess) => void,
): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { stdio: ["ignore", "pipe", "pipe"] });
    onSpawn?.(child);
    const out: Buffer[] = [];
    let err = "";
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => {
      err = (err + chunk.toString()).slice(-STDERR_TAIL);
    });
    child.on("error", reject);
    child.on("close", (code, signal) => {
      if (code === 0) resolve(Buffer.concat(out).toString());
      else {
        reject(
          new Error(
            `${command} exited with ${signal ?? code}: ${err.trim() || "(no output)"}`,
          ),
        );
      }
    });
  });
}

async function probe(input: string): Promise<Probe> {
  let output: string;
  try {
    output = await run(
      "ffprobe",
      [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        input,
      ],
      // Registered so a shutdown kills it too (handle() then sees `stopping`
      // first and puts the video back instead of failing it).
      (child) => {
        if (current) current.child = child;
      },
    );
  } catch {
    throw new NotAVideo(
      "動画として読み込めませんでした（対応していない形式か、壊れたファイルです）",
    );
  } finally {
    if (current) current.child = null;
  }
  const result = readProbe(JSON.parse(output));
  if (!result) {
    throw new NotAVideo("映像が入っていないファイルです");
  }
  return result;
}

async function stillConverting(id: string): Promise<boolean> {
  const rows = await sql`
    select 1 from videos where id = ${id} and status = 'converting'`;
  return rows.length > 0;
}

/** Remove everything the worker may have written for a video. */
async function cleanUp(id: string): Promise<void> {
  await rm(workPath(storage, id), { recursive: true, force: true });
  await rm(partialVideoPath(storage, id), { recursive: true, force: true });
}

async function convert(id: string): Promise<void> {
  // A stop that arrived while the job was being claimed: don't start work
  // (handle() puts the video back without counting the attempt).
  if (stopping) throw new Gone();
  const input = uploadPath(storage, id);
  const info = await probe(input);
  const renditions = chooseRenditions(info);
  const work = workPath(storage, id);
  await rm(work, { recursive: true, force: true });
  for (const r of renditions) {
    await mkdir(path.join(work, String(r.quality)), { recursive: true });
  }

  // ffmpeg, at the lowest CPU priority, while checking every few seconds
  // that nobody deleted the video meanwhile.
  // Checked again after the awaits above, right before ffmpeg starts: from
  // here on shutdown() kills it through `current`.
  if (stopping) throw new Gone();
  const started = Date.now();
  let deleted = false;
  // This encode's own ffmpeg, and whether it is over: a status check still in
  // flight when it ends must not touch the next video's encoder.
  let encoder: ChildProcess | null = null;
  let settled = false;
  const encoding = run(
    "nice",
    [
      "-n",
      "19",
      "ffmpeg",
      ...ffmpegArgs(input, work, renditions, info, THREADS),
    ],
    (child) => {
      encoder = child;
      if (current) current.child = child;
    },
  );
  const watch = setInterval(() => {
    stillConverting(id)
      .then((ok) => {
        if (!settled && !ok && !deleted) {
          deleted = true;
          encoder?.kill("SIGKILL");
        }
      })
      .catch(() => {});
  }, POLL_MS);
  try {
    await encoding;
  } catch (error) {
    if (deleted) throw new Gone();
    throw error;
  } finally {
    settled = true;
    clearInterval(watch);
    if (current) current.child = null;
  }
  const encodeSeconds = (Date.now() - started) / 1000;
  if (deleted || stopping) throw new Gone();

  // Encrypt each piece into the partial folder, dropping the plaintext as
  // it goes so the disk holds at most one extra copy.
  const dataKey = newDataKey();
  const partial = partialVideoPath(storage, id);
  await rm(partial, { recursive: true, force: true });
  const stored: StoredRendition[] = [];
  let storedBytes = 0;
  for (const r of renditions) {
    const dir = path.join(work, String(r.quality));
    const list = readSegmentList(
      await readFile(path.join(dir, "list.csv"), "utf8"),
    );
    if (list.length === 0) throw new Error(`no pieces for ${r.quality}p`);
    await mkdir(path.join(partial, String(r.quality)), { recursive: true });
    let bytes = 0;
    for (const [index, piece] of list.entries()) {
      const plain = await readFile(path.join(dir, path.basename(piece.file)));
      const sealed = encryptSegment(
        dataKey,
        segmentAad(id, r.quality, index),
        plain,
      );
      await writeFile(
        path.join(partial, segmentName(r.quality, index)),
        sealed,
        {
          mode: 0o600,
        },
      );
      bytes += sealed.length;
      await rm(path.join(dir, path.basename(piece.file)), { force: true });
    }
    stored.push({
      quality: r.quality,
      width: r.width,
      height: r.height,
      segmentSeconds: list.map((piece) => piece.seconds),
      bytes,
    });
    storedBytes += bytes;
  }
  await rm(work, { recursive: true, force: true });

  const final = videoPath(storage, id);
  await rm(final, { recursive: true, force: true });
  await rename(partial, final);

  // Only a video still being converted becomes ready; if it was deleted
  // meanwhile, nothing matches and what was written goes away.
  const done = await sql`
    update videos set
      status = 'ready',
      stored_bytes = ${storedBytes},
      duration_seconds = ${info.durationSeconds},
      renditions = ${sql.json(stored)},
      wrapped_key = ${wrapDataKey(master, id, dataKey)},
      converted_at = now(),
      updated_at = now(),
      error = null
    where id = ${id} and status = 'converting'
    returning id`;
  if (done.length === 0) {
    await rm(final, { recursive: true, force: true });
    throw new Gone();
  }
  await rm(input, { force: true });
  log("converted", {
    id,
    durationSeconds: info.durationSeconds,
    encodeSeconds,
    speed: Math.round((info.durationSeconds / encodeSeconds) * 100) / 100,
    qualities: renditions.map((r) => r.quality),
    storedBytes,
  });
}

async function markFailed(id: string, reason: string): Promise<void> {
  const rows = await sql`
    update videos set status = 'failed', error = ${reason}, updated_at = now()
    where id = ${id} and status = 'converting'
    returning id`;
  await cleanUp(id);
  // A failed video keeps nothing on disk (and counts nothing against quota):
  // not its upload, and not a finished folder an earlier try renamed into
  // place before the database update that would have made it ready failed.
  // Only after this update matched: a row in any other state isn't ours.
  if (rows.length > 0) {
    await rm(uploadPath(storage, id), { force: true });
    await rm(videoPath(storage, id), { recursive: true, force: true });
  }
}

/** Take the oldest waiting video; null when there is none. */
async function claim(): Promise<{ id: string; attempts: number } | null> {
  const rows = await sql<{ id: string; attempts: number }[]>`
    update videos set
      status = 'converting',
      attempts = attempts + 1,
      conversion_started_at = now(),
      updated_at = now()
    where id = (
      select id from videos
      where status = 'queued'
      order by uploaded_at nulls last, created_at
      for update skip locked
      limit 1)
    returning id, attempts`;
  return rows[0] ?? null;
}

async function handle(job: { id: string; attempts: number }): Promise<void> {
  const { id, attempts } = job;
  if (attempts > MAX_ATTEMPTS) {
    await markFailed(id, `変換に${MAX_ATTEMPTS}回失敗しました`);
    log("gave up", { id, attempts });
    return;
  }
  log("converting", { id, attempt: attempts });
  current = { id, child: null };
  try {
    await convert(id);
  } catch (error) {
    if (stopping) {
      // Shut down mid-way: put it back without counting the attempt.
      await cleanUp(id);
      await sql`
        update videos set status = 'queued', attempts = attempts - 1,
          updated_at = now()
        where id = ${id} and status = 'converting'`;
      log("put back for the next start", { id });
    } else if (error instanceof Gone || !(await stillConverting(id))) {
      await cleanUp(id);
      // The app deletes the upload along with the row; if that failed (or
      // storage was off there), nothing else needs it now either.
      const row = await sql`select 1 from videos where id = ${id}`;
      if (row.length === 0) await rm(uploadPath(storage, id), { force: true });
      log("deleted while converting", { id });
    } else if (error instanceof NotAVideo) {
      await markFailed(id, error.message);
      log("not a video", { id, reason: error.message });
    } else {
      const detail = (error as Error).message.slice(-500);
      await cleanUp(id);
      if (attempts >= MAX_ATTEMPTS) {
        await markFailed(id, `変換に失敗しました: ${detail}`);
      } else {
        await sql`
          update videos set status = 'queued', error = ${detail},
            updated_at = now()
          where id = ${id} and status = 'converting'`;
      }
      log("conversion failed", { id, attempt: attempts, error: detail });
    }
  } finally {
    current = null;
  }
}

/**
 * Startup: only one worker runs, so anything `converting` was interrupted by
 * a restart; queue it again and clear every scratch and partial folder.
 */
async function recover(): Promise<void> {
  const back = await sql`
    update videos set status = 'queued', updated_at = now()
    where status = 'converting'
    returning id`;
  if (back.length > 0) log("requeued interrupted", { count: back.length });
  const checks = await recoverForensicJobs(sql);
  if (checks > 0) log("requeued interrupted leak checks", { count: checks });
  await rm(workRoot(storage), { recursive: true, force: true });
  await mkdir(workRoot(storage), { recursive: true, mode: 0o700 });
  await mkdir(videosDir(storage), { recursive: true, mode: 0o700 });
  for (const name of await readdir(videosDir(storage))) {
    if (name.startsWith(".") && name.endsWith(".partial")) {
      await rm(path.join(videosDir(storage), name), {
        recursive: true,
        force: true,
      });
    }
  }
}

function shutdown(signal: string): void {
  if (stopping) return;
  stopping = true;
  log("stopping", { signal });
  current?.child?.kill("SIGKILL");
  forensicStop?.abort();
  wake?.();
}

/**
 * Viewing-log retention and the per-viewer cache budget, on a timer of its
 * own so a long conversion doesn't hold it up (worker/housekeeping.ts).
 */
let tidying = false;
async function housekeeping(): Promise<void> {
  if (tidying || stopping) return;
  tidying = true;
  try {
    await tidyUp();
    await requeueStuckChecks();
  } finally {
    tidying = false;
  }
}

/** Retention, cache budget, old leak checks; a failure is logged. */
async function tidyUp(): Promise<void> {
  try {
    const purged = await purgeLogs(sql);
    const closed = await purgeAlerts(sql, LOG_DAYS);
    const cache = await tidyCache(sql, storage, CACHE_BUDGET);
    const forensic = await purgeForensic(sql, storage);
    if (
      purged.logs ||
      purged.playbacks ||
      closed.alerts ||
      closed.blocks ||
      cache.evicted ||
      cache.dropped ||
      forensic.jobs ||
      forensic.files
    ) {
      log("housekeeping", {
        ...purged,
        closedAlerts: closed.alerts,
        liftedBlocks: closed.blocks,
        ...cache,
        forensicJobs: forensic.jobs,
        forensicFiles: forensic.files,
      });
    }
  } catch (error) {
    log("housekeeping failed", { error: (error as Error).message });
  }
}

/**
 * A check whose outcome couldn't be stored stays `running`; when this
 * worker runs none, it goes back in the queue. Apart from tidyUp, so a
 * file it can't delete doesn't keep a check stuck.
 */
async function requeueStuckChecks(): Promise<void> {
  if (forensicBusy) return;
  try {
    const requeued = await recoverForensicJobs(sql, 60);
    if (requeued > 0) log("requeued stuck leak checks", { count: requeued });
  } catch (error) {
    log("requeueing stuck leak checks failed", {
      error: (error as Error).message,
    });
  }
}

/**
 * Warnings and automatic blocks (alerts.ts), on a timer of its own: a block
 * should not wait for a conversion to finish. A failed round is logged and
 * the next one tries again.
 */
let detecting = false;
async function detection(): Promise<void> {
  if (detecting || stopping) return;
  detecting = true;
  try {
    const found = await runDetection(sql);
    if (found.newAlerts || found.blocked.length) {
      log("alerts", {
        findings: found.findings,
        newAlerts: found.newAlerts,
        blocked: found.blocked,
      });
    }
  } catch (error) {
    log("detection failed", { error: (error as Error).message });
  } finally {
    detecting = false;
  }
}

/**
 * Discord, on its own timer too, one round at a time: a slow or failing
 * webhook delays only the messages, never detection or blocking.
 */
let notifying = false;
let warnedNoWebhook = false;
async function notification(): Promise<void> {
  if (notifying || stopping) return;
  notifying = true;
  try {
    const sent = await sendNotifications(sql, DISCORD_WEBHOOK, PUBLIC_ORIGIN);
    if (sent.skipped && !warnedNoWebhook) {
      warnedNoWebhook = true;
      log("discord: DISCORD_WEBHOOK_URL is not set; not sending warnings", {
        skipped: sent.skipped,
      });
    }
    if (sent.sent || sent.failed || sent.summarized) log("discord", sent);
  } catch (error) {
    log("notification failed", { error: (error as Error).message });
  } finally {
    notifying = false;
  }
}

/**
 * Run the oldest queued leak check, if any (docs/design.md, "Invisible
 * mark"); true when one ran.
 */
async function forensicRound(): Promise<boolean> {
  forensicBusy = true;
  try {
    return await forensicCheck();
  } finally {
    forensicBusy = false;
  }
}

async function forensicCheck(): Promise<boolean> {
  let job;
  try {
    job = await claimForensicJob(sql);
  } catch (error) {
    log("database error", { error: (error as Error).message });
    return false;
  }
  if (!job) return false;
  log("checking leak", { id: job.id });
  forensicStop = new AbortController();
  if (stopping) forensicStop.abort();
  try {
    const outcome = await runForensicJob({
      sql,
      storage,
      master,
      job,
      signal: forensicStop.signal,
    });
    log("leak check", { id: job.id, outcome });
  } catch (error) {
    // Its outcome couldn't be stored (the database is away): it stays
    // `running` until housekeeping puts it back once this one is idle.
    log("leak check failed", { id: job.id, error: (error as Error).message });
  } finally {
    forensicStop = null;
  }
  return true;
}

process.on("SIGTERM", () => shutdown("SIGTERM"));
process.on("SIGINT", () => shutdown("SIGINT"));

async function main(): Promise<void> {
  await recover();
  log("ready", { storage });
  void housekeeping();
  const tidyTimer = setInterval(() => void housekeeping(), HOUSEKEEPING_MS);
  void detection();
  const detectTimer = setInterval(() => void detection(), DETECT_MS);
  const notifyTimer = setInterval(() => void notification(), NOTIFY_MS);
  while (!stopping) {
    let job: { id: string; attempts: number } | null = null;
    try {
      job = await claim();
    } catch (error) {
      log("database error", { error: (error as Error).message });
    }
    if (job) {
      await handle(job);
      continue;
    }
    // Leak checks only between conversions: one at a time, at low priority.
    if (await forensicRound()) continue;
    await sleep(POLL_MS);
  }
  clearInterval(tidyTimer);
  clearInterval(detectTimer);
  clearInterval(notifyTimer);
  await sql.end({ timeout: 5 });
  log("stopped");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
