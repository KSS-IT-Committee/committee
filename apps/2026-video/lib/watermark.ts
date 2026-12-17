/**
 * The ffmpeg command that turns one stored piece (MPEG-TS, ~4 s) into what a
 * viewer receives: the picture re-encoded with their watermark burned in,
 * the sound copied as is, packed as fragmented MP4 that Media Source
 * Extensions take. Pure (no I/O), so it is unit-tested.
 *
 * Timing: `-copyts` keeps the stored timestamps, `-avoid_negative_ts
 * disabled` stops ffmpeg moving them, and the mp4 muxer's `frag_discont`
 * writes them into each fragment (`tfdt`) instead of restarting at 0.
 * `negative_cts_offsets` lets the first frame keep its exact time despite
 * B-frames. `delay_moov` holds the init segment back until the first packets
 * are in, so the AAC config copied out of the MPEG-TS reaches it (without
 * it Chrome rejects the audio track). Every piece therefore lands on the
 * timeline exactly where it was
 * cut from, with audio and video in step, and the player only shifts the
 * whole video once by the first piece's start (docs/design.md).
 */

import type { WatermarkSeeds } from "./play-token.ts";
import type { EncodeMode } from "./video-layout.ts";

export type { EncodeMode };

/** Encoder settings per mode (docs/design.md, "Encoding"). */
export const ENCODER = {
  normal: { preset: "veryfast", crf: 23 },
  fast: { preset: "ultrafast", crf: 28 },
} as const;

/** Seconds the watermark stays in one place before jumping. */
export const WATERMARK_HOLD_SECONDS = 3;

/** The codec string of what the encoder produces (High profile, level 4.2). */
export const VIDEO_CODEC = "avc1.64002a";
export const AUDIO_CODEC = "mp4a.40.2";

export function pieceMimeType(hasAudio: boolean): string {
  const codecs = hasAudio ? `${VIDEO_CODEC},${AUDIO_CODEC}` : VIDEO_CODEC;
  return `video/mp4; codecs="${codecs}"`;
}

/**
 * The watermark's text: login ID and playback code. Usernames are any
 * non-blank text up to 32 characters, so anything outside plain ASCII
 * letters, digits and `._-@+` becomes `?`: the text goes into an ffmpeg
 * filter, where quotes, colons, backslashes and `%` mean something.
 */
export function watermarkText(username: string, code: string): string {
  const safe = (text: string) => text.replace(/[^A-Za-z0-9._@+-]/g, "?");
  return `${safe(username)} ${safe(code)}`;
}

/** Threads for one encoder: 1080p needs two to keep ahead of playback. */
export function encoderThreads(height: number): number {
  return height >= 1080 ? 2 : 1;
}

/**
 * The drawtext filter: small white text at ~30% opacity with a faint dark
 * edge (readable on light and dark pictures), jumping every few seconds to a
 * position computed from the playback's seeds and the absolute time, so the
 * jumps continue across pieces and differ between playbacks.
 */
export function watermarkFilter(options: {
  text: string;
  height: number;
  seeds: WatermarkSeeds;
  fontFile: string;
}): string {
  const { text, height, seeds, fontFile } = options;
  if (!/^[A-Za-z0-9._@+? -]+$/.test(text)) throw new Error("bad text");
  if (!/^[\w./-]+$/.test(fontFile)) throw new Error("bad font path");
  const size = Math.max(12, Math.round(height / 30));
  const margin = Math.round(size / 2);
  const slot = `floor(t/${WATERMARK_HOLD_SECONDS})`;
  // (slot * a + b) mod 101 walks 0..100 in a playback-specific order.
  const spot = (a: number, b: number) => `mod(${slot}*${a}+${b},101)/100`;
  const x = `${margin}+(w-tw-${2 * margin})*${spot(seeds.ax, seeds.bx)}`;
  const y = `${margin}+(h-th-${2 * margin})*${spot(seeds.ay, seeds.by)}`;
  return [
    `drawtext=fontfile=${fontFile}`,
    `text='${text}'`,
    "expansion=none",
    `fontsize=${size}`,
    "fontcolor=white@0.3",
    `borderw=${Math.max(1, Math.round(size / 16))}`,
    "bordercolor=black@0.3",
    `x='${x}'`,
    `y='${y}'`,
  ].join(":");
}

/** Where to cut a clip's first/last piece, in seconds of the stored timeline. */
export type PieceCut = {
  from: number | null;
  to: number | null;
  hasAudio: boolean;
};

/**
 * How much earlier than asked a cut is made. The stored start time is read
 * rounded (ffprobe prints microseconds), so a frame that starts exactly at
 * the cut can seem to start a hair before it and be dropped. 1 ms is far
 * below a frame (8 ms at 120 fps) and a sound nobody hears.
 */
const CUT_TOLERANCE_SECONDS = 0.001;

const seconds = (n: number) => {
  if (!Number.isFinite(n) || n < 0) throw new Error("bad cut");
  return Math.max(0, n - CUT_TOLERANCE_SECONDS).toFixed(6);
};

/**
 * `start=…:end=…` for the trim/atrim filters (exact to the frame/sample): a
 * frame starting at the start is kept, one starting at the end is not.
 */
function cutRange(cut: PieceCut): string {
  const parts = [];
  if (cut.from !== null) parts.push(`start=${seconds(cut.from)}`);
  if (cut.to !== null) parts.push(`end=${seconds(cut.to)}`);
  return parts.join(":");
}

/**
 * Arguments for `ffmpeg` reading the plain stored piece(s) on stdin and
 * writing the watermarked fMP4 to stdout. Run it under `nice -n 10`.
 *
 * With `cut` (a clip's first or last piece, docs/design.md "Clips"), frames
 * and sound outside the range are dropped before encoding, so nothing outside
 * the clip is ever sent: the picture through `trim`, the sound through
 * `atrim` and re-encoded (copied AAC can only be cut at whole ~21 ms frames).
 * Timestamps stay on the stored timeline (`-copyts`), like uncut pieces.
 */
export function pieceEncodeArgs(options: {
  mode: EncodeMode;
  height: number;
  text: string;
  seeds: WatermarkSeeds;
  fontFile: string;
  cut?: PieceCut | null;
  /**
   * The invisible mark's filters (lib/forensic-mark.ts markFilter), applied
   * after the cut and before the visible text, so the text stays crisp.
   */
  mark?: string | null;
}): string[] {
  const { preset, crf } = ENCODER[options.mode];
  const threads = String(encoderThreads(options.height));
  const cut =
    options.cut && (options.cut.from !== null || options.cut.to !== null)
      ? options.cut
      : null;
  const watermark = watermarkFilter(options);
  const audio = cut
    ? cut.hasAudio
      ? [
          "-af",
          `atrim=${cutRange(cut)}`,
          "-c:a",
          "aac",
          "-b:a",
          "128k",
          "-ac",
          "2",
        ]
      : []
    : ["-c:a", "copy", "-bsf:a", "aac_adtstoasc"];
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-threads",
    threads,
    "-f",
    "mpegts",
    "-i",
    "pipe:0",
    "-copyts",
    "-avoid_negative_ts",
    "disabled",
    "-map",
    "0:v:0",
    "-map",
    "0:a:0?",
    "-map_metadata",
    "-1",
    "-filter_threads",
    "1",
    "-vf",
    [
      ...(cut ? [`trim=${cutRange(cut)}`] : []),
      ...(options.mark ? [options.mark] : []),
      watermark,
    ].join(","),
    "-c:v",
    "libx264",
    "-threads",
    threads,
    "-preset",
    preset,
    "-crf",
    String(crf),
    "-profile:v",
    "high",
    "-level:v",
    "4.2",
    "-pix_fmt",
    "yuv420p",
    // One keyframe at the start: the piece is one GOP, like the stored one.
    "-g",
    "100000",
    "-sc_threshold",
    "0",
    ...audio,
    "-f",
    "mp4",
    "-movflags",
    "frag_keyframe+empty_moov+delay_moov+default_base_moof+frag_discont+negative_cts_offsets",
    "pipe:1",
  ];
}
