/**
 * The invisible mark's detector, the half that touches files and ffmpeg
 * (docs/design.md, "Invisible mark"): decodes the leaked file and the
 * stored original into small gray frames and hands them to the pure
 * engine in lib/forensic-detect.ts. Used by the worker's job queue
 * (worker/forensic-jobs.ts) and by the command line (worker/forensic-cli.ts).
 * No database here: callers pass the stored video and the candidates.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import {
  alignLeak,
  type Alignment,
  blindDecode,
  blur,
  collectPieces,
  estimateShading,
  type Evidence,
  evidenceFor,
  falseMatchBound,
  fitWarp,
  footageNeeded,
  frameFeatures,
  type FrameMeasure,
  type FramePair,
  grayFrom,
  HINT_P,
  measureFrame,
  type MeasureInput,
  type PieceMeasure,
  type Shading,
  type Signal,
  type SignsOf,
  storedTimeOf,
  toSignal,
  type Warp,
} from "../lib/forensic-detect.ts";
import { encodePayload, markWindows } from "../lib/forensic-mark.ts";
import { readProbe } from "./plan.ts";

/** Tiny frames for time alignment. */
const SIGNAL_SIZE = { width: 64, height: 36 };
/** The original's frames for measuring, per picture (aspect kept). */
const ORIGINAL_WIDTH = 128;
/** The leak's frames for measuring: the longer side (aspect kept). */
const LEAK_SIZE = 256;
/** Leak frames measured per second (the pattern changes over ~1 s). */
const MEASURE_RATE = 5;
/** Only this much of the leak is analysed (seconds from its start). */
export const MAX_ANALYSIS_SECONDS = 15 * 60;
/** Pieces a leak must span before the screen's shading is estimated. */
const SHADING_MIN_PIECES = 8;
/** Frame pairs the warp is fitted on. */
const WARP_PAIRS = 16;

const STDERR_TAIL = 4_000;

export type Progress = (stage: string) => void;

/** One stored video, as far as the detector needs it. */
export type StoredSource = {
  mediaId: string;
  /** The size decoded (the smallest is enough). */
  quality: number;
  width: number;
  height: number;
  segmentSeconds: number[];
  /** One stored piece, decrypted. */
  readPiece(index: number): Promise<Buffer>;
};

type Frame = { time: number; data: Uint8Array };

/**
 * Start a program that a stop (`signal`) kills: refused when already
 * stopped, killed on a later stop, the listener removed when it exits.
 */
function startChild(
  command: string,
  args: string[],
  signal?: AbortSignal,
): ChildProcessWithoutNullStreams {
  if (signal?.aborted) throw new Error("stopped");
  const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"] });
  if (signal) {
    const abort = () => child.kill("SIGKILL");
    signal.addEventListener("abort", abort, { once: true });
    child.once("close", () => signal.removeEventListener("abort", abort));
  }
  // A program may stop reading early; its exit code says why.
  child.stdin.on("error", () => {});
  return child;
}

/** Run a program to the end; its stdout, or an error with `failure`. */
function runChild(
  command: string,
  args: string[],
  input: Buffer | null,
  failure: string,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = startChild(command, args, signal);
    } catch (error) {
      reject(error);
      return;
    }
    let text = "";
    child.stdout.on("data", (c: Buffer) => (text += c.toString()));
    child.stderr.resume();
    child.on("error", reject);
    child.on("close", (code) => {
      if (signal?.aborted) reject(new Error("stopped"));
      else if (code === 0) resolve(text);
      else reject(new Error(failure));
    });
    child.stdin.end(input ?? undefined);
  });
}

/**
 * Run ffmpeg writing raw gray frames of `width`×`height` to stdout, with a
 * showinfo filter last so each frame's own time can be read from stderr;
 * calls `onFrame` with every frame in order. `map` picks the video stream
 * (default the first). `feed` writes the input to stdin (for the input
 * "pipe:0"); success waits for it too. Aborting `signal` kills it.
 */
function decodeGray(options: {
  inputArgs: string[];
  map?: string;
  filters: string;
  width: number;
  height: number;
  onFrame: (frame: Frame) => void;
  feed?: (stdin: NodeJS.WritableStream) => Promise<void>;
  signal?: AbortSignal;
}): Promise<void> {
  const { width, height, signal } = options;
  const size = width * height;
  return new Promise((resolve, reject) => {
    let child: ChildProcessWithoutNullStreams;
    try {
      child = startChild(
        "nice",
        [
          "-n",
          "15",
          "ffmpeg",
          "-hide_banner",
          "-nostdin",
          "-loglevel",
          "info",
          "-threads",
          "2",
          ...options.inputArgs,
          "-map",
          options.map ?? "0:v:0",
          "-an",
          "-sn",
          "-dn",
          "-vf",
          `${options.filters},scale=${width}:${height}:flags=area,format=gray,showinfo`,
          "-fps_mode",
          "passthrough",
          "-f",
          "rawvideo",
          "pipe:1",
        ],
        signal,
      );
    } catch (error) {
      reject(error);
      return;
    }
    const times: number[] = [];
    const pending: Uint8Array[] = [];
    let buffer: Buffer = Buffer.alloc(0);
    let tail = "";
    let line = "";
    const flush = () => {
      while (pending.length > 0 && times.length > 0) {
        options.onFrame({ time: times.shift()!, data: pending.shift()! });
      }
    };
    child.stdout.on("data", (chunk: Buffer) => {
      buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
      while (buffer.length >= size) {
        pending.push(new Uint8Array(buffer.subarray(0, size)));
        buffer = buffer.subarray(size);
      }
      flush();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      const lines = (line + chunk.toString()).split("\n");
      line = lines.pop() ?? "";
      for (const l of lines) {
        const match = /showinfo.*\bpts_time:\s*(-?[\d.]+(?:e-?\d+)?)/.exec(l);
        if (match) times.push(Number(match[1]));
        else tail = `${tail}${l}\n`.slice(-STDERR_TAIL);
      }
      flush();
    });
    // The feed settles on its own (finished, or stdin closed under it); a
    // failed one (a piece that can't be read) stops ffmpeg.
    const fed: Promise<void> = options.feed
      ? options
          .feed(child.stdin)
          .then(() => {
            child.stdin.end();
          })
          .catch((error: unknown) => {
            child.kill("SIGKILL");
            throw error;
          })
      : Promise.resolve().then(() => {
          child.stdin.end();
        });
    fed.catch(() => {});
    child.on("error", reject);
    child.on("close", (code, sig) => {
      flush();
      if (signal?.aborted) {
        reject(new Error("stopped"));
      } else if (code === 0) {
        fed.then(resolve, reject);
      } else {
        fed.then(
          () =>
            reject(
              new Error(
                `ffmpeg exited with ${sig ?? code}: ${tail.trim().slice(-800)}`,
              ),
            ),
          reject,
        );
      }
    });
  });
}

/**
 * Write the stored pieces `from`..`to` in order, minding backpressure.
 * Stops (without error) when stdin closes under it: ffmpeg has stopped
 * reading, and its exit says why.
 */
function feedPieces(source: StoredSource, from: number, to: number) {
  return async (stdin: NodeJS.WritableStream) => {
    const stream = stdin as NodeJS.WritableStream & {
      destroyed?: boolean;
      writableEnded?: boolean;
    };
    const closed = () => stream.destroyed === true || stream.writableEnded;
    for (let i = from; i <= to; i++) {
      const plain = await source.readPiece(i);
      if (closed()) return;
      if (!stdin.write(plain)) {
        await new Promise<void>((done) => {
          const settle = () => {
            stdin.off("drain", settle);
            stdin.off("close", settle);
            stdin.off("error", settle);
            done();
          };
          stdin.on("drain", settle);
          stdin.on("close", settle);
          stdin.on("error", settle);
        });
        if (closed()) return;
      }
    }
  };
}

/** ~every 1/rate seconds, keeping each picked frame's own time. */
const every = (rate: number) =>
  `select='isnan(prev_selected_t)+gte(t-prev_selected_t\\,${(1 / rate - 0.001).toFixed(4)})'`;

const STORED_INPUT = ["-f", "mpegts", "-copyts", "-i", "pipe:0"];

/** The original's time-alignment signal (stored timeline). */
export async function originalSignal(
  source: StoredSource,
  signal?: AbortSignal,
): Promise<Signal> {
  const times: number[] = [];
  const features: Float32Array[] = [];
  await decodeGray({
    inputArgs: STORED_INPUT,
    filters: every(10),
    ...SIGNAL_SIZE,
    feed: feedPieces(source, 0, source.segmentSeconds.length - 1),
    onFrame: (f) => {
      times.push(f.time);
      features.push(
        frameFeatures(SIGNAL_SIZE.width, SIGNAL_SIZE.height, f.data),
      );
    },
    signal,
  });
  return toSignal(times, features);
}

/** Where the first stored piece starts (as lib/playback.ts sizeTiming). */
export async function timingStart(
  source: StoredSource,
  signal?: AbortSignal,
): Promise<number> {
  const plain = await source.readPiece(0);
  const out = await runChild(
    "ffprobe",
    [
      "-v",
      "error",
      "-f",
      "mpegts",
      "-show_entries",
      "format=start_time",
      "-of",
      "json",
      "pipe:0",
    ],
    plain,
    "ffprobe failed",
    signal,
  );
  const start = Number(
    (JSON.parse(out) as { format?: { start_time?: string } }).format
      ?.start_time,
  );
  return Number.isFinite(start) ? start : 0;
}

export type LeakInfo = {
  /** ffprobe's index of the moving picture (not cover art). */
  videoStream: number;
  width: number;
  height: number;
  durationSeconds: number;
};

export async function probeLeak(
  file: string,
  signal?: AbortSignal,
): Promise<LeakInfo> {
  const json = await runChild(
    "ffprobe",
    [
      "-v",
      "error",
      "-print_format",
      "json",
      "-show_format",
      "-show_streams",
      file,
    ],
    null,
    "動画として読み込めませんでした",
    signal,
  );
  const probe = readProbe(JSON.parse(json));
  if (!probe) throw new Error("映像が入っていないファイルです");
  return probe;
}

const evenHeight = (width: number, w: number, h: number) =>
  Math.max(2, Math.round((width * h) / w / 2) * 2);

/** The leak's time-alignment signal and its measuring frames, one decode. */
export async function readLeak(
  file: string,
  info: LeakInfo,
  signal?: AbortSignal,
): Promise<{ signal: Signal; frames: Frame[]; width: number; height: number }> {
  const times: number[] = [];
  const features: Float32Array[] = [];
  const map = `0:${info.videoStream}`;
  await decodeGray({
    inputArgs: ["-t", String(MAX_ANALYSIS_SECONDS), "-i", file],
    map,
    filters: every(10),
    ...SIGNAL_SIZE,
    onFrame: (f) => {
      times.push(f.time);
      features.push(
        frameFeatures(SIGNAL_SIZE.width, SIGNAL_SIZE.height, f.data),
      );
    },
    signal,
  });
  // LEAK_SIZE on the longer side: a portrait leak keeps as few pixels as a
  // landscape one.
  const landscape = info.width >= info.height;
  const width = landscape
    ? LEAK_SIZE
    : evenHeight(LEAK_SIZE, info.height, info.width);
  const height = landscape
    ? evenHeight(LEAK_SIZE, info.width, info.height)
    : LEAK_SIZE;
  const frames: Frame[] = [];
  await decodeGray({
    inputArgs: ["-t", String(MAX_ANALYSIS_SECONDS), "-i", file],
    map,
    filters: every(MEASURE_RATE),
    width,
    height,
    onFrame: (f) => frames.push(f),
    signal,
  });
  // The leak's own clock may not start at 0; count from its first frame.
  const zero = Math.min(times[0] ?? 0, frames[0]?.time ?? 0);
  return {
    signal: toSignal(
      times.map((t) => t - zero),
      features,
    ),
    frames: frames.map((f) => ({ time: f.time - zero, data: f.data })),
    width,
    height,
  };
}

/**
 * The original's frames nearest to each of `wanted` stored times (sorted),
 * decoding only the pieces that cover them.
 */
async function originalFrames(
  source: StoredSource,
  start: number,
  wanted: number[],
  width: number,
  height: number,
  signal?: AbortSignal,
): Promise<(Frame | null)[]> {
  const out: (Frame | null)[] = wanted.map(() => null);
  if (wanted.length === 0) return out;
  const windows = markWindows(
    start,
    source.segmentSeconds,
    0,
    source.segmentSeconds.length - 1,
  );
  const pieceOf = (t: number) =>
    Math.max(
      0,
      windows.findIndex((w) => t >= w.start && t < w.end),
    );
  const from = Math.max(0, pieceOf(wanted[0]) - 1);
  const last = wanted[wanted.length - 1];
  const lastPiece = windows.findIndex((w) => last >= w.start && last < w.end);
  const to = Math.min(
    windows.length - 1,
    (lastPiece < 0 ? windows.length - 1 : lastPiece) + 1,
  );
  let at = 0;
  let previous: Frame | null = null;
  await decodeGray({
    inputArgs: STORED_INPUT,
    filters: "null",
    width,
    height,
    feed: feedPieces(source, from, to),
    onFrame: (f) => {
      // Each wanted time takes the frame closest to it.
      while (at < wanted.length && previous && f.time >= wanted[at]) {
        out[at] =
          Math.abs(previous.time - wanted[at]) <= Math.abs(f.time - wanted[at])
            ? previous
            : f;
        at++;
      }
      previous = f;
    },
    signal,
  });
  while (at < wanted.length && previous) {
    out[at] = previous;
    at++;
  }
  return out;
}

/** Frames averaged per registration pair (~5 s at MEASURE_RATE). */
const BLOCK_FRAMES = 25;

/**
 * Means of consecutive matched frames, original and leak, in blocks of
 * BLOCK_FRAMES; the WARP_PAIRS blocks with the most detail.
 */
function averagedPairs(
  pairs: { leak: Frame; original: Frame }[],
  ow: number,
  oh: number,
  lw: number,
  lh: number,
): FramePair[] {
  const out: { pair: FramePair; detail: number }[] = [];
  for (let at = 0; at < pairs.length; at += BLOCK_FRAMES) {
    const block = pairs.slice(at, at + BLOCK_FRAMES);
    if (block.length < Math.min(5, pairs.length)) break;
    const o = new Float32Array(ow * oh);
    const l = new Float32Array(lw * lh);
    for (const p of block) {
      for (let i = 0; i < o.length; i++)
        o[i] += p.original.data[i] / block.length;
      for (let i = 0; i < l.length; i++) l[i] += p.leak.data[i] / block.length;
    }
    let s = 0;
    let s2 = 0;
    for (const v of o) {
      s += v;
      s2 += v * v;
    }
    out.push({
      pair: {
        original: { width: ow, height: oh, data: o },
        leak: { width: lw, height: lh, data: l },
      },
      detail: s2 / o.length - (s / o.length) ** 2,
    });
  }
  return out
    .sort((a, b) => b.detail - a.detail)
    .slice(0, WARP_PAIRS)
    .map((x) => x.pair);
}

/** A candidate for whom the leak is scored. */
export type Candidate = {
  /** Shown as is (login ID, playback code, …). */
  key: string;
  /** Coded payloads this candidate may have got for each stored piece. */
  codedOf: (piece: number) => number[][];
};

export type CandidateScore = Evidence & {
  key: string;
  /** Chance of a wrong match among all candidates (≤). */
  falseMatch: number;
  /** Leaked seconds needed for a match; null when it never got there. */
  footageSeconds: number | null;
};

export type Analysis = {
  alignment: { corr: number; z: number; windows: Alignment[] };
  /** The leak's seconds that matched and where they are in the video. */
  leakFrom: number;
  leakTo: number;
  storedFrom: number;
  storedTo: number;
  warp: Warp;
  warpCost: number;
  frames: number;
  pieces: PieceMeasure[];
  analysedSeconds: number;
};

/**
 * Align the leak with the stored video and measure the mark in every
 * matched frame. `leak` comes from readLeak; `original` from
 * originalSignal of the same source.
 */
export async function measureLeak(options: {
  source: StoredSource;
  leak: Awaited<ReturnType<typeof readLeak>>;
  original: Signal;
  start: number;
  progress?: Progress;
  signal?: AbortSignal;
}): Promise<Analysis | null> {
  const { source, leak, original, start, progress, signal } = options;
  const aligned = alignLeak(leak.signal, original);
  if (!aligned || aligned.windows.length === 0) return null;
  const windows = markWindows(
    start,
    source.segmentSeconds,
    0,
    source.segmentSeconds.length - 1,
  );
  // Only frames placed inside the stored video: a leak running on past the
  // matched part keeps its last window's shift, which may point after the
  // end (or before the start), where there is nothing to compare.
  const storedStart = windows[0]?.start ?? start;
  const storedEnd = windows.at(-1)?.end ?? start;
  const placed = leak.frames
    .map((f) => ({ f, t: storedTimeOf(aligned.windows, f.time) }))
    .filter(
      (x): x is { f: Frame; t: number } =>
        x.t !== null && x.t >= storedStart && x.t < storedEnd,
    )
    .sort((a, b) => a.t - b.t);
  if (placed.length === 0) return null;
  progress?.("元動画のフレームを読み込み中");
  const ow = ORIGINAL_WIDTH;
  const oh = evenHeight(ORIGINAL_WIDTH, source.width, source.height);
  const originals = await originalFrames(
    source,
    start,
    placed.map((x) => x.t),
    ow,
    oh,
    signal,
  );
  const pairs = placed
    .map((x, i) => ({
      leak: x.f,
      leakTime: x.f.time,
      t: x.t,
      original: originals[i],
    }))
    .filter(
      (x): x is { leak: Frame; leakTime: number; t: number; original: Frame } =>
        x.original !== null,
    );
  if (pairs.length === 0) return null;

  progress?.("位置合わせ中");
  // The warp is fitted on averages of consecutive matched frames: moving
  // content averages out alike on both sides, so a frame matched a little
  // early or late (another frame rate) doesn't throw the fit off.
  const scale = leak.width / ow;
  const toGray = (f: Frame, w: number, h: number) => grayFrom(w, h, f.data);
  const blocks = averagedPairs(pairs, ow, oh, leak.width, leak.height);
  const pairsAt = (sigma: number): FramePair[] =>
    blocks.map((b) => ({
      original: blur(b.original, sigma),
      leak: blur(b.leak, sigma * scale),
    }));
  const { warp, cost } = fitWarp(pairsAt);

  progress?.("透かしを測定中");
  const inputOf = (p: (typeof pairs)[number]): MeasureInput => {
    const original = toGray(p.original, ow, oh);
    return {
      original: blur(original, 1),
      leak: blur(toGray(p.leak, leak.width, leak.height), scale),
      // About the mark's own 32×18 cells, as its weights were computed.
      regional: blur(original, ow / 32),
    };
  };
  // The screen's uneven brightness, when the leak spans enough pieces for
  // the mark to average out (estimateShading).
  const spanned = new Set(
    pairs.map((p) => windows.findIndex((w) => p.t >= w.start && p.t < w.end)),
  );
  let shading: Shading | null = null;
  if (spanned.size >= SHADING_MIN_PIECES) {
    const every = Math.max(1, Math.floor(pairs.length / 300));
    shading = estimateShading(
      pairs.filter((_, i) => i % every === 0).map(inputOf),
      warp,
    );
  }
  const measures: FrameMeasure[] = [];
  for (const p of pairs) {
    if (signal?.aborted) throw new Error("stopped");
    const m = measureFrame(inputOf(p), warp, shading);
    if (m) measures.push({ leakTime: p.leakTime, time: p.t, m });
  }
  const pieces = collectPieces(measures, windows);
  const leakTimes = pairs.map((p) => p.leakTime);
  const storedTimes = pairs.map((p) => p.t);
  return {
    alignment: aligned,
    leakFrom: Math.min(...leakTimes),
    leakTo: Math.max(...leakTimes),
    storedFrom: Math.min(...storedTimes),
    storedTo: Math.max(...storedTimes),
    warp,
    warpCost: cost,
    frames: measures.length,
    pieces,
    analysedSeconds:
      leak.frames.length > 0 ? leak.frames[leak.frames.length - 1].time : 0,
  };
}

/**
 * Every candidate's evidence, best first. `total` is how many candidates
 * were scored in all (the confidence accounts for every one of them).
 */
export function scoreCandidates(
  pieces: PieceMeasure[],
  signsOf: SignsOf,
  candidates: Candidate[],
  total = candidates.length,
): CandidateScore[] {
  return candidates
    .map((c) => {
      const evidence = evidenceFor(pieces, signsOf, c.codedOf);
      const falseMatch = falseMatchBound(evidence.p, total);
      // The others are its rivals, as in verdictOf.
      const rivals = candidates.filter((o) => o !== c).map((o) => o.codedOf);
      return {
        key: c.key,
        ...evidence,
        falseMatch,
        footageSeconds:
          falseMatch <= HINT_P
            ? footageNeeded(pieces, signsOf, c.codedOf, total, rivals)
            : null,
      };
    })
    .sort((a, b) => a.p - b.p || b.z - a.z);
}

/** A candidate that is one code for every piece. */
export function codeCandidate(key: string, code: string): Candidate {
  const coded = [encodePayload(code)];
  return { key, codedOf: () => coded };
}

export { blindDecode };
