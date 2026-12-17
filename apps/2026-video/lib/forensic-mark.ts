/**
 * The invisible (forensic) mark (docs/design.md, "Invisible mark"): every
 * piece a viewer gets carries a faint, very smooth brightness pattern that
 * encodes the playback's code, on top of the visible watermark. Pure (no
 * I/O); shared by the app (lib/watermark.ts adds the filter to each piece's
 * encode) and the worker's detector (worker/forensic.ts), so it imports
 * nothing but Node built-ins and sibling files, with `.ts` extensions.
 *
 * - Payload: the 6-character code (30 bits) plus a 12-bit CRC, coded with
 *   the rate-1/2, K=7 convolutional code (0o171, 0o133) into 96 bits.
 * - Each stored piece n (~4 s) carries 8 of those bits, one per smooth
 *   pattern (BASIS): bit `((8n + j) * 37) mod 96` on pattern j, its sign
 *   flipped by a secret keyed per video and piece. A whole video cycles
 *   through all 96 bits every 12 pieces (48 s).
 * - The pattern is the sum of the 8 patterns times ±1, scaled so its
 *   strongest point is MARK_PEAK luma levels, faded in and out over each
 *   piece, and weaker on dark pixels. Every pattern averages to zero over the
 *   picture, so a brightness or exposure change does not touch it.
 *
 * The detector does not need to decode bits: it correlates what it measures
 * with each logged code's expected signs, which works on a few pieces
 * already (lib/forensic-detect.ts). Decoding the bits blind (Viterbi, CRC)
 * is the fallback when no candidate matches.
 */

import { createHmac } from "node:crypto";

import { pieceStarts } from "./play-plan.ts";
import { CODE_ALPHABET, CODE_LENGTH } from "./play-token.ts";
import { deriveKey } from "./video-crypto.ts";

/* ─────────────────────────── payload ─────────────────────────── */

export const CODE_BITS = CODE_LENGTH * 5;
export const CRC_BITS = 12;
const TAIL_BITS = 6;
/** Bits in, before coding: the code, its CRC and the encoder's flush. */
const INFO_BITS = CODE_BITS + CRC_BITS + TAIL_BITS;
/** Coded bits carried by a video (and repeated every 12 pieces). */
export const CODED_BITS = INFO_BITS * 2;

const G1 = 0o171;
const G2 = 0o133;

function parity(n: number): number {
  let x = n;
  x ^= x >> 4;
  x ^= x >> 2;
  x ^= x >> 1;
  return x & 1;
}

/** The code's 30 bits, most significant first; null when it isn't one. */
export function codeToBits(code: string): number[] | null {
  if (code.length !== CODE_LENGTH) return null;
  const bits: number[] = [];
  for (const char of code) {
    const value = CODE_ALPHABET.indexOf(char);
    if (value < 0) return null;
    for (let b = 4; b >= 0; b--) bits.push((value >> b) & 1);
  }
  return bits;
}

export function bitsToCode(bits: number[]): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    let value = 0;
    for (let b = 0; b < 5; b++) value = (value << 1) | (bits[i * 5 + b] & 1);
    code += CODE_ALPHABET[value];
  }
  return code;
}

/** CRC-12 (x^12 + x^11 + x^3 + x^2 + x + 1) of a bit list, as 12 bits. */
export function crc12(bits: number[]): number[] {
  let reg = 0;
  for (const bit of bits) {
    const top = ((reg >> 11) & 1) ^ (bit & 1);
    reg = (reg << 1) & 0xfff;
    if (top) reg ^= 0x80f;
  }
  const out: number[] = [];
  for (let b = 11; b >= 0; b--) out.push((reg >> b) & 1);
  return out;
}

function convolve(info: number[]): number[] {
  const out: number[] = [];
  let state = 0;
  for (const bit of info) {
    const reg = (bit << 6) | state;
    out.push(parity(reg & G1), parity(reg & G2));
    state = reg >> 1;
  }
  return out;
}

/** The 96 coded bits that carry a code; throws on a malformed code. */
export function encodePayload(code: string): number[] {
  const bits = codeToBits(code);
  if (!bits) throw new Error("bad code");
  return convolve([...bits, ...crc12(bits), ...new Array(TAIL_BITS).fill(0)]);
}

/**
 * Soft-decision Viterbi decoding of the 96 coded bits. `soft[i]` > 0 means
 * bit i looks like 1, < 0 like 0, its size how sure; 0 means unknown. The
 * code (only when its CRC checks) and how well the decoded bits agree with
 * the soft values (1: every bit as measured).
 */
export function decodePayload(soft: ArrayLike<number>): {
  code: string | null;
  agreement: number;
} {
  if (soft.length !== CODED_BITS) throw new Error("bad length");
  const STATES = 64;
  let metric = new Float64Array(STATES).fill(-Infinity);
  metric[0] = 0;
  const from: Int8Array[] = [];
  const steps = INFO_BITS;
  for (let step = 0; step < steps; step++) {
    const next = new Float64Array(STATES).fill(-Infinity);
    const choice = new Int8Array(STATES * 2).fill(-1);
    const s1 = soft[2 * step];
    const s2 = soft[2 * step + 1];
    // The tail is all zeros.
    const inputs = step >= CODE_BITS + CRC_BITS ? [0] : [0, 1];
    for (let state = 0; state < STATES; state++) {
      if (metric[state] === -Infinity) continue;
      for (const bit of inputs) {
        const reg = (bit << 6) | state;
        const o1 = parity(reg & G1) ? 1 : -1;
        const o2 = parity(reg & G2) ? 1 : -1;
        const to = reg >> 1;
        const m = metric[state] + o1 * s1 + o2 * s2;
        if (m > next[to]) {
          next[to] = m;
          // Remember where it came from: the dropped low bit and the input.
          choice[to * 2] = state & 1;
          choice[to * 2 + 1] = bit;
        }
      }
    }
    from.push(choice);
    metric = next;
  }
  // Terminated in state 0; walk back.
  const bits: number[] = new Array(steps);
  let state = 0;
  for (let step = steps - 1; step >= 0; step--) {
    const choice = from[step];
    const bit = choice[state * 2 + 1];
    const low = choice[state * 2];
    bits[step] = bit;
    state = ((state << 1) & 0x3f) | low;
  }
  const data = bits.slice(0, CODE_BITS);
  const crc = bits.slice(CODE_BITS, CODE_BITS + CRC_BITS);
  const ok = crc12(data).every((b, i) => b === crc[i]);
  const coded = convolve(bits);
  let agree = 0;
  let total = 0;
  for (let i = 0; i < CODED_BITS; i++) {
    total += Math.abs(soft[i]);
    agree += (coded[i] ? 1 : -1) * soft[i];
  }
  return {
    code: ok ? bitsToCode(data) : null,
    agreement: total > 0 ? agree / total : 0,
  };
}

/* ─────────────────────────── patterns ─────────────────────────── */

/**
 * The smooth patterns: cos(πu·x)·cos(πv·y) over the picture (x, y in 0..1),
 * lowest frequencies first. Each averages to zero, has no edge, and is at
 * most two half-waves across, so it survives scaling, blur and filming.
 */
export const BASIS: readonly (readonly [number, number])[] = [
  [1, 0],
  [0, 1],
  [1, 1],
  [2, 0],
  [0, 2],
  [2, 1],
  [1, 2],
  [2, 2],
];
export const SLOTS = BASIS.length;

export function basisAt(j: number, x: number, y: number): number {
  const [u, v] = BASIS[j];
  return Math.cos(Math.PI * u * x) * Math.cos(Math.PI * v * y);
}

/** The pattern is drawn on this grid, then scaled up smoothly. */
export const GRID_WIDTH = 32;
export const GRID_HEIGHT = 18;

/** Strongest point of the pattern, in 8-bit luma levels (full strength). */
export const MARK_PEAK = 3;
/** Seconds the pattern takes to fade in at a piece's start (and out). */
export const RAMP_SECONDS = 1;

/** Which coded bit pattern j of stored piece n carries. */
export function slotBit(piece: number, j: number): number {
  return ((piece * SLOTS + j) * 37) % CODED_BITS;
}

/** The key the signs are derived with (never leaves the server). */
export function markKey(master: Buffer): Buffer {
  return deriveKey(master, "forensic-mark");
}

/** The secret ±1 per pattern of one stored piece of one stored video. */
export function pieceSigns(
  key: Buffer,
  mediaId: string,
  piece: number,
): number[] {
  const bytes = createHmac("sha256", key)
    .update(`kss-video:mark:${mediaId}:${piece}`)
    .digest();
  return BASIS.map((_, j) => (bytes[j] & 1 ? 1 : -1));
}

/** The ±1 per pattern that piece `piece` gets for a code's coded bits. */
export function pieceChips(
  signs: number[],
  coded: number[],
  piece: number,
): number[] {
  return signs.map((s, j) => s * (coded[slotBit(piece, j)] ? 1 : -1));
}

/**
 * How far each pattern is pushed for these chips: the same for all, so
 * the strongest point of the sum is MARK_PEAK levels.
 */
export function chipAmplitude(chips: number[]): number {
  let peak = 0;
  for (let gy = 0; gy < GRID_HEIGHT; gy++) {
    const y = (gy + 0.5) / GRID_HEIGHT;
    for (let gx = 0; gx < GRID_WIDTH; gx++) {
      const x = (gx + 0.5) / GRID_WIDTH;
      let sum = 0;
      for (let j = 0; j < SLOTS; j++) sum += chips[j] * basisAt(j, x, y);
      peak = Math.max(peak, Math.abs(sum));
    }
  }
  return peak > 0 ? MARK_PEAK / peak : 0;
}

/**
 * How strong the pattern is at time `t` of a piece that runs from `start`
 * to `end` (stored timeline, seconds): 0 at both ends, rising and falling
 * as a raised cosine over RAMP_SECONDS (half the piece when it is short).
 */
export function envelope(t: number, start: number, end: number): number {
  const length = end - start;
  if (!(length > 0)) return 0;
  const ramp = Math.min(RAMP_SECONDS, length / 2);
  const x = Math.min(t - start, end - t) / ramp;
  if (x <= 0) return 0;
  if (x >= 1) return 1;
  return 0.5 - 0.5 * Math.cos(Math.PI * x);
}

/** A stored piece's place on the stored timeline (seconds). */
export type MarkWindow = { piece: number; start: number; end: number };

/**
 * Where stored pieces `from`..`to` of a size sit on the stored timeline:
 * `timingStart` is where piece 0 starts (lib/playback.ts sizeTiming), and
 * the piece list's durations give the rest.
 */
export function markWindows(
  timingStart: number,
  segmentSeconds: number[],
  from: number,
  to: number,
): MarkWindow[] {
  const starts = pieceStarts(segmentSeconds);
  const out: MarkWindow[] = [];
  for (let piece = from; piece <= to && piece < starts.length; piece++) {
    const start = timingStart + starts[piece];
    out.push({ piece, start, end: start + segmentSeconds[piece] });
  }
  return out;
}

/* ─────────────────────────── the filter ─────────────────────────── */

const num = (n: number) => {
  if (!Number.isFinite(n)) throw new Error("bad number");
  return String(Math.round(n * 1e6) / 1e6);
};

/**
 * Strength over a region of mean luma `x` (8-bit): half on black, full
 * from 64, fading out above 235 so highlights don't clip one way. Dark,
 * flat areas (a dark stage) are where a change shows most.
 */
export function lumaWeight(x: number): number {
  const dark = 0.5 + 0.5 * Math.min(1, Math.max(0, (x - 16) / 48));
  const light = Math.min(1, Math.max(0, (255 - x) / 20));
  return dark * light;
}

/**
 * The ffmpeg filters that add the mark for one playback's code to the
 * stored pieces in `windows`, as a filtergraph fragment with one input and
 * one output (it goes in `-vf` between trim and drawtext):
 *
 *   split → [copy] shrunk to 32×18 (area: each cell's mean luma), 16-bit
 *   → geq draws the pattern for the frame's time, weighted by the cell's
 *   luma (lumaWeight) → scaled up (bilinear) to width×height and dithered
 *   down to 8 bits → blend adds it to the picture (grainmerge: A + B − 128;
 *   the chroma planes are 128, so colour is untouched).
 *
 * Only the tiny grid is computed per pixel; at full size it is one
 * upscale and one add (the cost is measured in docs/design.md).
 */
export function markFilter(options: {
  key: Buffer;
  mediaId: string;
  code: string;
  windows: MarkWindow[];
  width: number;
  height: number;
}): string {
  const { key, mediaId, code, windows, width, height } = options;
  if (!Number.isInteger(width) || width <= 0) throw new Error("bad width");
  if (!Number.isInteger(height) || height <= 0) throw new Error("bad height");
  const coded = encodePayload(code);
  const terms = windows.map((w) => {
    const chips = pieceChips(pieceSigns(key, mediaId, w.piece), coded, w.piece);
    const amp = chipAmplitude(chips);
    const pattern = chips
      .map((c, j) => {
        const [u, v] = BASIS[j];
        const fx = u === 0 ? "" : `*cos(${num(Math.PI * u)}*(X+0.5)/W)`;
        const fy = v === 0 ? "" : `*cos(${num(Math.PI * v)}*(Y+0.5)/H)`;
        return `${c > 0 ? "+" : "-"}${num(amp)}${fx}${fy}`;
      })
      .join("");
    const ramp = Math.min(RAMP_SECONDS, (w.end - w.start) / 2);
    // envelope(): a raised cosine of how far into the ramp, 0 outside.
    const env = `0.5-0.5*cos(PI*clip(min(T-${num(w.start)},${num(w.end)}-T)/${num(ramp)},0,1))`;
    return `(${env})*(${pattern})`;
  });
  // The grid is 16-bit, so the pattern keeps its fractions until the
  // upscale; dithered down to 8 bits, it adds up to the right brightness on
  // average instead of in visible 1-level steps (contours in dark areas).
  const luma = "(p(X,Y)/256)";
  const weight = `(0.5+0.5*clip((${luma}-16)/48,0,1))*clip((255-${luma})/20,0,1)`;
  const lum = terms.length
    ? `32768+256*(${terms.join("+")})*${weight}`
    : "32768";
  return [
    "split[fm_a][fm_b]",
    `[fm_b]scale=${GRID_WIDTH}:${GRID_HEIGHT}:flags=area,format=yuv420p16le,` +
      `geq=lum='${lum}':cb=32768:cr=32768,` +
      `scale=${width}:${height}:flags=bilinear,format=yuv420p[fm_p]`,
    "[fm_a][fm_p]blend=all_mode=grainmerge",
  ].join(";");
}
