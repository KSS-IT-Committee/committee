/**
 * The invisible mark's detector, the half that touches files and ffmpeg
 * (docs/design.md, "Invisible mark"): decodes the leaked file and the
 * stored originals (sound, tiny frames, frames for measuring) and hands
 * them to the pure engines, lib/forensic-align.ts (where in which video)
 * and lib/forensic-detect.ts (the mark). Used by the worker's job queue
 * (worker/forensic-jobs.ts) and by the command line (worker/forensic-cli.ts).
 * No database here: callers pass the stored videos and the candidates.
 */

import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";

import {
  type Alignment,
  AUDIO_SAMPLE_RATE,
  audioBands,
  audioFeatures,
  coarseVisualFeatures,
  coarseVisualRows,
  downsample,
  LEAK_FRAMINGS,
  registeredFeatures,
  registeredPoints,
  registeredRows,
  rms,
  type Series,
  shrinkGray,
  storedTimeOf,
  VISUAL_RATE,
} from "../lib/forensic-align.ts";
import {
  blindDecode,
  blur,
  collectPieces,
  estimateShading,
  type Evidence,
  evidenceFor,
  falseMatchBound,
  fitQuality,
  fitWarp,
  footageNeeded,
  type FrameMeasure,
  type FramePair,
  grayFrom,
  HINT_P,
  measureFrame,
  type MeasureInput,
  type PieceMeasure,
  sampleAt,
  type Shading,
  type SignsOf,
  type Warp,
  warpedLeak,
  warpPoint,
} from "../lib/forensic-detect.ts";
import { encodePayload, markWindows } from "../lib/forensic-mark.ts";
import { readProbe } from "./plan.ts";

/** The leak's tiny frames (10 a second) for placing it in time. */
const LEAK_SIGNAL = { width: 96, height: 54 };
/** The original's tiny frames for the same. */
const ORIGINAL_SIGNAL = { width: 64, height: 36 };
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
/** Frames the picture check compares at other moments. */
const CHECK_FRAMES = 16;
/** Moments (seconds) the picture check compares against, besides 0. */
const FAR_SHIFTS = [-3, -1.5, 1.5, 3];
const NEAR_SHIFTS = [-0.4, -0.2, 0.2, 0.4];
/** Below this robust R², a frame isn't the original's picture. */
export const PICTURE_MIN_FIT = 0.45;
/** Sound quieter than this (RMS of full scale) is no sound. */
const SILENT = 1e-3;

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

/**
 * Run ffmpeg writing the first sound stream as mono float PCM at
 * AUDIO_SAMPLE_RATE to stdout; all of it, or an error. `feed` as in
 * decodeGray.
 */
function decodePcm(options: {
  inputArgs: string[];
  map: string;
  feed?: (stdin: NodeJS.WritableStream) => Promise<void>;
  signal?: AbortSignal;
}): Promise<Float32Array> {
  const { signal } = options;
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
          "error",
          "-threads",
          "1",
          ...options.inputArgs,
          "-map",
          options.map,
          "-vn",
          "-sn",
          "-dn",
          "-ac",
          "1",
          "-ar",
          String(AUDIO_SAMPLE_RATE),
          "-f",
          "f32le",
          "pipe:1",
        ],
        signal,
      );
    } catch (error) {
      reject(error);
      return;
    }
    const chunks: Buffer[] = [];
    let tail = "";
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.stderr.on("data", (c: Buffer) => {
      tail = `${tail}${c.toString()}`.slice(-STDERR_TAIL);
    });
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
      if (signal?.aborted) {
        reject(new Error("stopped"));
        return;
      }
      if (code !== 0) {
        fed.then(
          () =>
            reject(
              new Error(
                `ffmpeg exited with ${sig ?? code}: ${tail.trim().slice(-800)}`,
              ),
            ),
          reject,
        );
        return;
      }
      fed.then(() => {
        const all = Buffer.concat(chunks);
        const pcm = new Float32Array(Math.floor(all.length / 4));
        for (let i = 0; i < pcm.length; i++) pcm[i] = all.readFloatLE(i * 4);
        resolve(pcm);
      }, reject);
    });
  });
}

/** Start times (seconds) of a file's streams, by kind; ffprobe's own. */
async function streamStarts(
  input: string | Buffer,
  signal?: AbortSignal,
): Promise<{ video: number | null; audio: number | null }> {
  const json = await runChild(
    "ffprobe",
    [
      "-v",
      "error",
      ...(typeof input === "string" ? [] : ["-f", "mpegts"]),
      "-show_entries",
      "stream=codec_type,start_time:stream_disposition=attached_pic",
      "-of",
      "json",
      typeof input === "string" ? input : "pipe:0",
    ],
    typeof input === "string" ? null : input,
    "ffprobe failed",
    signal,
  );
  const streams =
    (
      JSON.parse(json) as {
        streams?: {
          codec_type?: string;
          start_time?: string;
          disposition?: { attached_pic?: number };
        }[];
      }
    ).streams ?? [];
  const first = (kind: string) => {
    const s = streams.find(
      (x) => x.codec_type === kind && !x.disposition?.attached_pic,
    );
    const t = Number(s?.start_time);
    return s ? (Number.isFinite(t) ? t : 0) : null;
  };
  return { video: first("video"), audio: first("audio") };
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

/** Raw band energies of a stored video's sound, pieces from..to; null if none. */
export async function storedSound(
  source: StoredSource,
  from: number,
  to: number,
  signal?: AbortSignal,
): Promise<Series | null> {
  const starts = await streamStarts(await source.readPiece(from), signal);
  if (starts.audio === null) return null;
  const pcm = await decodePcm({
    inputArgs: STORED_INPUT,
    map: "0:a:0",
    feed: feedPieces(source, from, to),
    signal,
  });
  if (pcm.length < AUDIO_SAMPLE_RATE) return null;
  return audioBands(pcm, starts.audio);
}

export async function storedSoundIndex(
  source: StoredSource,
  signal?: AbortSignal,
): Promise<Series | null> {
  const bands = await storedSound(
    source,
    0,
    source.segmentSeconds.length - 1,
    signal,
  );
  return bands ? downsample(audioFeatures(bands), 5) : null;
}

export async function storedPictureIndex(
  source: StoredSource,
  signal?: AbortSignal,
): Promise<{ coarse: Series; registered: Series }> {
  const { width, height } = ORIGINAL_SIGNAL;
  const times: number[] = [];
  const frames: Uint8Array[] = [];
  await decodeGray({
    inputArgs: STORED_INPUT,
    filters: every(10),
    width,
    height,
    feed: feedPieces(source, 0, source.segmentSeconds.length - 1),
    onFrame: (f) => {
      times.push(f.time);
      frames.push(f.data);
    },
    signal,
  });
  return {
    coarse: coarseVisualFeatures(
      times,
      coarseVisualRows(width, height, frames),
    ),
    registered: registeredFeatures(
      times,
      registeredRows(frames.map((f) => pointSamples(width, height, f, null))),
    ),
  };
}

/** A tiny frame sampled at registeredPoints (through `warp` for a leak). */
function pointSamples(
  width: number,
  height: number,
  data: Uint8Array,
  warp: Warp | null,
): Float32Array {
  const gray = grayFrom(width, height, data);
  const points = registeredPoints();
  const out = new Float32Array(points.length);
  for (const [k, p] of points.entries()) {
    const [u, v] = warp ? warpPoint(warp, p.u, p.v) : [p.u, p.v];
    out[k] = sampleAt(gray, u, v);
  }
  return out;
}

export type LeakInfo = {
  /** ffprobe's index of the moving picture (not cover art). */
  videoStream: number;
  width: number;
  height: number;
  durationSeconds: number;
  hasAudio: boolean;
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

/** The leak's picture: tiny frames for placing, frames for measuring. */
export type LeakPicture = {
  /** 10 a second, LEAK_SIGNAL sized, on the leak's clock (0 = first frame). */
  tiny: Frame[];
  /** Coarse picture features of `tiny`, one per LEAK_FRAMINGS. */
  coarse: Series[];
  /** MEASURE_RATE a second, `width`×`height`. */
  frames: Frame[];
  width: number;
  height: number;
  /** The first frame's own time (the leak's clock starts there). */
  zero: number;
};

export async function readLeak(
  file: string,
  info: LeakInfo,
  signal?: AbortSignal,
): Promise<LeakPicture> {
  const map = `0:${info.videoStream}`;
  // LEAK_SIZE on the longer side: a portrait leak keeps as few pixels as a
  // landscape one.
  const landscape = info.width >= info.height;
  const width = landscape
    ? LEAK_SIZE
    : evenHeight(LEAK_SIZE, info.height, info.width);
  const height = landscape
    ? evenHeight(LEAK_SIZE, info.width, info.height)
    : LEAK_SIZE;
  // One decode, 10 a second: every frame shrunk for placing, every other
  // one kept to measure.
  const tiny: Frame[] = [];
  const frames: Frame[] = [];
  await decodeGray({
    inputArgs: ["-t", String(MAX_ANALYSIS_SECONDS), "-i", file],
    map,
    filters: every(VISUAL_RATE),
    width,
    height,
    onFrame: (f) => {
      tiny.push({
        time: f.time,
        data: shrinkGray(
          f.data,
          width,
          height,
          LEAK_SIGNAL.width,
          LEAK_SIGNAL.height,
        ),
      });
      const last = frames.at(-1);
      if (!last || f.time - last.time >= 1 / MEASURE_RATE - 0.001) {
        frames.push(f);
      }
    },
    signal,
  });
  // The leak's own clock may not start at 0; count from its first frame.
  const zero = Math.min(tiny[0]?.time ?? 0, frames[0]?.time ?? 0);
  const shift = (f: Frame) => ({ time: f.time - zero, data: f.data });
  const tinyFrames = tiny.map(shift);
  return {
    tiny: tinyFrames,
    coarse: LEAK_FRAMINGS.map((framing) =>
      coarseVisualFeatures(
        tinyFrames.map((f) => f.time),
        coarseVisualRows(
          LEAK_SIGNAL.width,
          LEAK_SIGNAL.height,
          tinyFrames.map((f) => f.data),
          framing,
        ),
      ),
    ),
    frames: frames.map(shift),
    width,
    height,
    zero,
  };
}

/** The leak's sound, on the leak's clock: 50 and 10 a second. */
export type LeakSound = { fine: Series; coarse: Series };

/**
 * The leak's sound features, or null when it has no sound or only
 * silence. Its clock is the picture's: the sound's start is placed by the
 * streams' own start times.
 */
export async function readLeakSound(
  file: string,
  info: LeakInfo,
  signal?: AbortSignal,
): Promise<LeakSound | null> {
  if (!info.hasAudio) return null;
  // The sound is optional: anything wrong with it leaves the picture.
  let starts: Awaited<ReturnType<typeof streamStarts>>;
  let pcm: Float32Array;
  try {
    starts = await streamStarts(file, signal);
    if (starts.audio === null) return null;
    pcm = await decodePcm({
      inputArgs: ["-t", String(MAX_ANALYSIS_SECONDS), "-i", file],
      map: "0:a:0",
      signal,
    });
  } catch (error) {
    if (signal?.aborted) throw error;
    return null;
  }
  if (pcm.length < AUDIO_SAMPLE_RATE * 3 || rms(pcm) < SILENT) return null;
  const fine = audioFeatures(
    audioBands(pcm, starts.audio - (starts.video ?? starts.audio)),
  );
  return { fine, coarse: downsample(fine, 5) };
}

/**
 * The leak's picture on the original's grid (registeredRows), given where
 * the picture sits in it (`warp`).
 */
export function leakRegistered(leak: LeakPicture, warp: Warp): Series {
  return registeredFeatures(
    leak.tiny.map((f) => f.time),
    registeredRows(
      leak.tiny.map((f) =>
        pointSamples(LEAK_SIGNAL.width, LEAK_SIGNAL.height, f.data, warp),
      ),
    ),
  );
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
  const size = Math.min(
    BLOCK_FRAMES,
    Math.max(1, Math.floor(pairs.length / 4)),
  );
  for (let at = 0; at < pairs.length; at += size) {
    const block = pairs.slice(at, at + size);
    if (block.length < Math.min(size, pairs.length)) break;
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

/** Where the picture sits in the leaked frame, fitted on matched frames. */
function warpOf(
  pairs: { leak: Frame; original: Frame }[],
  ow: number,
  oh: number,
  lw: number,
  lh: number,
): { warp: Warp; cost: number } {
  // Fitted on averages of consecutive matched frames: moving content
  // averages out alike on both sides, so a frame matched a little early
  // or late (another frame rate) doesn't throw the fit off.
  const scale = lw / ow;
  const blocks = averagedPairs(pairs, ow, oh, lw, lh);
  return fitWarp((sigma) =>
    blocks.map((b) => ({
      original: blur(b.original, sigma),
      leak: blur(b.leak, sigma * scale),
    })),
  );
}

/** Leak frames placed by `windows`, inside the stored video, by stored time. */
function placedFrames(
  frames: Frame[],
  windows: Alignment[],
  storedStart: number,
  storedEnd: number,
  shift: number,
): { f: Frame; t: number }[] {
  return frames
    .map((f) => {
      const t = storedTimeOf(windows, f.time);
      return { f, t: t === null ? null : t + shift };
    })
    .filter(
      (x): x is { f: Frame; t: number } =>
        x.t !== null && x.t >= storedStart && x.t < storedEnd,
    )
    .sort((a, b) => a.t - b.t);
}

/** Evenly spread picks of at most `count` from a list. */
function spread<T>(list: T[], count: number): T[] {
  if (list.length <= count) return list;
  return Array.from(
    { length: count },
    (_, i) => list[Math.floor(((i + 0.5) * list.length) / count)],
  );
}

/**
 * The warp for a placement: frames at the placed moments, a few dozen
 * from across the leak. On a fixed camera the background alone fits it,
 * even at a slightly wrong moment, which is what the registered search
 * (leakRegistered) needs.
 */
export async function placementWarp(options: {
  source: StoredSource;
  leak: LeakPicture;
  windows: Alignment[];
  start: number;
  signal?: AbortSignal;
}): Promise<{ warp: Warp; cost: number } | null> {
  const { source, leak, windows, start, signal } = options;
  const marks = markWindows(
    start,
    source.segmentSeconds,
    0,
    source.segmentSeconds.length - 1,
  );
  const placed = spread(
    placedFrames(
      leak.frames,
      windows,
      marks[0]?.start ?? start,
      marks.at(-1)?.end ?? start,
      0,
    ),
    WARP_PAIRS * 4,
  );
  if (placed.length < 4) return null;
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
  const pairs = placed.flatMap((x, i) =>
    originals[i] ? [{ leak: x.f, original: originals[i] }] : [],
  );
  if (pairs.length < 4) return null;
  return warpOf(pairs, ow, oh, leak.width, leak.height);
}

/** What the picture says about a placement. */
export type PictureCheck = {
  /** Median robust R² of leak frames against the placed moments. */
  fit: number;
  /** How much better the placed moments fit than ±1.5–3 s away (plain R²). */
  margin: number;
  /** The leak's picture moves (else `margin` says nothing). */
  moving: boolean;
  /** Seconds the picture moved the placement by (sound and picture apart). */
  shift: number;
  /** Seconds of the leak left out as frozen while the original moves. */
  frozenSeconds: number;
};

export type Analysis = {
  /** The leak's seconds that were measured and where they are in the video. */
  leakFrom: number;
  leakTo: number;
  storedFrom: number;
  storedTo: number;
  warp: Warp;
  warpCost: number;
  picture: PictureCheck;
  frames: number;
  pieces: PieceMeasure[];
  analysedSeconds: number;
};

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length ? s[Math.floor(s.length / 2)] : NaN;
};

/**
 * Measure the mark in every leak frame a placement covers (at most
 * `maxSeconds` of it, from the first moment it covers, when given), after checking
 * the picture: the frames must be the original's picture at those moments
 * (fit), a moving picture must fit there better than a moment away
 * (margin), a small constant shift of the moments is taken when the
 * picture prefers it (sound and picture recorded apart), and stretches
 * where the leak stands still while the original moves (a frozen frame
 * padded in) are left out.
 */
export async function measureLeak(options: {
  source: StoredSource;
  leak: LeakPicture;
  windows: Alignment[];
  start: number;
  /** A warp already fitted for this placement. */
  warp?: { warp: Warp; cost: number } | null;
  maxSeconds?: number;
  progress?: Progress;
  signal?: AbortSignal;
}): Promise<Analysis | null> {
  const { source, leak, windows, start, progress, signal } = options;
  const marks = markWindows(
    start,
    source.segmentSeconds,
    0,
    source.segmentSeconds.length - 1,
  );
  const storedStart = marks[0]?.start ?? start;
  const storedEnd = marks.at(-1)?.end ?? start;
  const first = Math.min(...windows.map((w) => w.leakFrom));
  const limit = first + (options.maxSeconds ?? Infinity);
  const frames = leak.frames.filter((f) => f.time <= limit);
  const ow = ORIGINAL_WIDTH;
  const oh = evenHeight(ORIGINAL_WIDTH, source.width, source.height);

  // The picture check's frames and the moments around them, decoded with
  // the frames to measure in one pass.
  const nominal = placedFrames(frames, windows, storedStart, storedEnd, 0);
  if (nominal.length === 0) return null;
  const checks = spread(nominal, CHECK_FRAMES);
  const shifts = [...FAR_SHIFTS, ...NEAR_SHIFTS];
  const wanted: { t: number; key: string }[] = nominal.map((x, i) => ({
    t: x.t,
    key: `m${i}`,
  }));
  for (const [c, x] of checks.entries()) {
    for (const s of shifts) wanted.push({ t: x.t + s, key: `c${c}:${s}` });
  }
  wanted.sort((a, b) => a.t - b.t);
  progress?.("元動画のフレームを読み込み中");
  const decoded = await originalFrames(
    source,
    start,
    wanted.map((w) => w.t),
    ow,
    oh,
    signal,
  );
  const byKey = new Map<string, Frame>();
  wanted.forEach((w, i) => {
    const f = decoded[i];
    if (f) byKey.set(w.key, f);
  });
  let pairs = nominal.flatMap((x, i) => {
    const original = byKey.get(`m${i}`);
    return original ? [{ leak: x.f, t: x.t, original }] : [];
  });
  if (pairs.length === 0) return null;

  progress?.("位置合わせ中");
  const fitted = options.warp ?? warpOf(pairs, ow, oh, leak.width, leak.height);
  const { warp, cost } = fitted;
  const scale = leak.width / ow;
  const grayOf = (f: Frame, w: number, h: number) => grayFrom(w, h, f.data);
  const leakGray = (f: Frame) =>
    blur(grayOf(f, leak.width, leak.height), scale);
  const originalGray = (f: Frame) => blur(grayOf(f, ow, oh), 1);

  // The picture check.
  // Per moment tried (the placed one, 0, and the near shifts): robust R²
  // and how much better than ±1.5–3 s away; the chosen shift's are kept.
  const fits = new Map<number, number[]>();
  const margins = new Map<number, number[]>();
  const near = new Map<number, number[]>();
  const add = (map: Map<number, number[]>, s: number, value: number) => {
    const list = map.get(s) ?? [];
    list.push(value);
    map.set(s, list);
  };
  for (const [c, x] of checks.entries()) {
    const i = nominal.indexOf(x);
    const original = byKey.get(`m${i}`);
    if (!original) continue;
    const l = leakGray(x.f);
    let far = -Infinity;
    for (const s of FAR_SHIFTS) {
      const o = byKey.get(`c${c}:${s}`);
      const q = o ? fitQuality(originalGray(o), l, warp) : null;
      if (q) far = Math.max(far, q.plain);
    }
    for (const s of [0, ...NEAR_SHIFTS]) {
      const o = s === 0 ? original : byKey.get(`c${c}:${s}`);
      const q = o ? fitQuality(originalGray(o), l, warp) : null;
      if (!q) continue;
      add(near, s, q.plain);
      add(fits, s, q.robust);
      if (Number.isFinite(far)) add(margins, s, q.plain - far);
    }
  }
  // Does the leak's picture move at all (mean change between frames)?
  const motion: number[] = [];
  for (let i = 1; i < checks.length; i++) {
    const a = checks[i - 1].f;
    const b = checks[i].f;
    if (Math.abs(b.time - a.time) > 30) continue;
    const da = leakGray(a).data;
    const db = leakGray(b).data;
    let s = 0;
    for (let k = 0; k < da.length; k++) s += Math.abs(da[k] - db[k]);
    motion.push(s / da.length);
  }
  const moving = median(motion) > 1;
  // A steady lag between sound and picture: the nearby moment the picture
  // fits best, when clearly better than the placed one.
  let shift = 0;
  if (moving) {
    const mean = (xs: number[] | undefined) =>
      xs && xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : -Infinity;
    const base = mean(near.get(0));
    for (const s of NEAR_SHIFTS) {
      const value = mean(near.get(s));
      if (value > base + 0.004 && value > mean(near.get(shift))) shift = s;
    }
  }
  if (shift !== 0) {
    // Measure at the corrected moments instead.
    const moved = placedFrames(frames, windows, storedStart, storedEnd, shift);
    const again = await originalFrames(
      source,
      start,
      moved.map((x) => x.t),
      ow,
      oh,
      signal,
    );
    pairs = moved.flatMap((x, i) =>
      again[i] ? [{ leak: x.f, t: x.t, original: again[i] }] : [],
    );
    if (pairs.length === 0) return null;
  }

  // Frozen stretches: per ~10 s of the leak, the leak's change between
  // frames against the original's at the matched moments.
  const frozen = new Set<number>();
  const bucket = (t: number) => Math.floor(t / 10);
  const changes = new Map<number, { leak: number[]; original: number[] }>();
  for (let i = 1; i < pairs.length; i++) {
    const a = pairs[i - 1];
    const b = pairs[i];
    if (bucket(a.leak.time) !== bucket(b.leak.time)) continue;
    if (Math.abs(b.leak.time - a.leak.time - (b.t - a.t)) > 0.05) continue;
    const la = warpedLeak(
      grayOf(a.leak, leak.width, leak.height),
      warp,
      ow,
      oh,
    );
    const lb = warpedLeak(
      grayOf(b.leak, leak.width, leak.height),
      warp,
      ow,
      oh,
    );
    let sl = 0;
    let so = 0;
    let n = 0;
    for (let k = 0; k < la.length; k++) {
      if (Number.isNaN(la[k]) || Number.isNaN(lb[k])) continue;
      sl += Math.abs(la[k] - lb[k]);
      so += Math.abs(a.original.data[k] - b.original.data[k]);
      n++;
    }
    if (n === 0) continue;
    const entry = changes.get(bucket(a.leak.time)) ?? {
      leak: [],
      original: [],
    };
    entry.leak.push(sl / n);
    entry.original.push(so / n);
    changes.set(bucket(a.leak.time), entry);
  }
  for (const [k, c] of changes) {
    const o = median(c.original);
    if (o > 1.5 && median(c.leak) < 0.25 * o) frozen.add(k);
  }
  const kept = pairs.filter((p) => !frozen.has(bucket(p.leak.time)));
  // The leak time left out: its frames, each standing for 1/MEASURE_RATE s.
  const frozenSeconds = Math.round((pairs.length - kept.length) / MEASURE_RATE);
  pairs = kept;
  if (pairs.length === 0) return null;

  progress?.("透かしを測定中");
  const inputOf = (p: (typeof pairs)[number]): MeasureInput => {
    const original = grayOf(p.original, ow, oh);
    return {
      original: blur(original, 1),
      leak: leakGray(p.leak),
      // About the mark's own 32×18 cells, as its weights were computed.
      regional: blur(original, ow / 32),
    };
  };
  // The screen's uneven brightness, when the leak spans enough pieces for
  // the mark to average out (estimateShading).
  const spanned = new Set(
    pairs.map((p) => marks.findIndex((w) => p.t >= w.start && p.t < w.end)),
  );
  let shading: Shading | null = null;
  if (spanned.size >= SHADING_MIN_PIECES) {
    const step = Math.max(1, Math.floor(pairs.length / 300));
    shading = estimateShading(
      pairs.filter((_, i) => i % step === 0).map(inputOf),
      warp,
    );
  }
  const measures: FrameMeasure[] = [];
  for (const p of pairs) {
    if (signal?.aborted) throw new Error("stopped");
    const m = measureFrame(inputOf(p), warp, shading);
    if (m) measures.push({ leakTime: p.leak.time, time: p.t, m });
  }
  const pieces = collectPieces(measures, marks);
  const leakTimes = pairs.map((p) => p.leak.time);
  const storedTimes = pairs.map((p) => p.t);
  return {
    leakFrom: Math.min(...leakTimes),
    leakTo: Math.max(...leakTimes),
    storedFrom: Math.min(...storedTimes),
    storedTo: Math.max(...storedTimes),
    warp,
    warpCost: cost,
    picture: {
      // At the moments the mark is measured at (the shift taken).
      fit: fits.get(shift)?.length ? median(fits.get(shift)!) : 0,
      margin: margins.get(shift)?.length ? median(margins.get(shift)!) : 0,
      moving,
      shift,
      frozenSeconds,
    },
    frames: measures.length,
    pieces,
    analysedSeconds: frames.length > 0 ? frames[frames.length - 1].time : 0,
  };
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
