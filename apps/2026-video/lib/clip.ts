/**
 * Clips (切り出し, docs/design.md "Clips"): reading and checking a time range,
 * and which stored pieces make up each piece of a clip. Pure (no Node or DOM
 * APIs), so the admin form, the server and the tests share it.
 */

import { pieceAt } from "./play-plan.ts";

/** The shortest clip that can be made, in seconds. */
export const MIN_CLIP_SECONDS = 1;

/**
 * A stored piece's real start can be a little off the time the segment list
 * gives (B-frames; ~0.1 s). Around a cut, pieces this close are encoded
 * together, so no frame right at the cut is missed.
 */
export const CUT_MARGIN_SECONDS = 0.5;

const round3 = (n: number) => Math.round(n * 1000) / 1000;

/**
 * A time typed as `90`, `1:30`, `1:30.5` or `1:02:03`, in seconds (to the
 * millisecond). Null when it isn't one.
 */
export function parseTimecode(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const match =
    /^\s*(?:(\d{1,2}):)?(?:(\d{1,4}):)?(\d{1,6}(?:\.\d{1,3})?)\s*$/.exec(text);
  if (!match) return null;
  const [, a, b, c] = match;
  // With one colon the first number is minutes; with two, hours then minutes.
  const hours = a !== undefined && b !== undefined ? Number(a) : 0;
  const minutes = b !== undefined ? Number(b) : a !== undefined ? Number(a) : 0;
  const seconds = Number(c);
  if ((a !== undefined || b !== undefined) && seconds >= 60) return null;
  if (a !== undefined && b !== undefined && minutes >= 60) return null;
  const total = hours * 3600 + minutes * 60 + seconds;
  return Number.isFinite(total) ? round3(total) : null;
}

/**
 * Seconds as `m:ss` or `h:mm:ss`, with the fraction to the millisecond when
 * there is one, so what parseTimecode reads back is the same time.
 */
export function formatTimecode(seconds: number): string {
  const ms = Math.max(0, Math.round(seconds * 1000));
  const whole = Math.floor(ms / 1000);
  const fraction =
    ms % 1000 === 0
      ? ""
      : `.${String(ms % 1000)
          .padStart(3, "0")
          .replace(/0+$/, "")}`;
  const h = Math.floor(whole / 3600);
  const m = Math.floor((whole % 3600) / 60);
  const s = `${String(whole % 60).padStart(2, "0")}${fraction}`;
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Why a range can't be a clip of a video `duration` long; null when it can. */
export function clipRangeProblem(
  start: number | null,
  end: number | null,
  duration: number,
): string | null {
  if (start === null)
    return "開始の時刻を 1:23 や 1:02:03 の形で入れてください";
  if (end === null) return "終了の時刻を 1:23 や 1:02:03 の形で入れてください";
  if (start < 0) return "開始は 0:00 以降にしてください";
  if (end > duration + 0.001) {
    return `終了は動画の長さ（${formatTimecode(duration)}）以内にしてください`;
  }
  if (end - start < MIN_CLIP_SECONDS) {
    return `終了は開始より ${MIN_CLIP_SECONDS} 秒以上あとにしてください`;
  }
  return null;
}

/** One piece of what a viewer gets, made from stored pieces `from`..`to`. */
export type PlannedPiece = {
  from: number;
  to: number;
  /** Where the piece starts and how long it is, on the viewer's timeline. */
  start: number;
  seconds: number;
  /** Cut here (seconds on the source's timeline), or null: no cut. */
  cutFrom: number | null;
  cutTo: number | null;
};

/** A whole video: every stored piece as it is. */
export function wholePieces(
  starts: number[],
  seconds: number[],
): PlannedPiece[] {
  return starts.map((start, i) => ({
    from: i,
    to: i,
    start,
    seconds: seconds[i],
    cutFrom: null,
    cutTo: null,
  }));
}

/**
 * The pieces of the clip `clipStart`..`clipEnd` (seconds of the source) of a
 * size whose stored pieces start at `starts` and last `seconds`. Its first
 * and last pieces are cut exactly at the range; each takes the stored pieces
 * within CUT_MARGIN_SECONDS of its cut, so a cut close to a piece boundary
 * still finds every frame. Times are on the clip's own timeline (0 at
 * `clipStart`).
 */
export function clipPieces(
  starts: number[],
  seconds: number[],
  clipStart: number,
  clipEnd: number,
): PlannedPiece[] {
  if (starts.length === 0 || !(clipEnd > clipStart)) return [];
  const m = CUT_MARGIN_SECONDS;
  const firstFrom = pieceAt(starts, clipStart - m);
  const firstTo = pieceAt(starts, clipStart + m);
  const lastFrom = pieceAt(starts, clipEnd - m);
  const lastTo = pieceAt(starts, clipEnd + m);
  const length = round3(clipEnd - clipStart);

  const groups: [number, number][] = [];
  if (firstTo >= lastFrom) {
    groups.push([firstFrom, Math.max(firstTo, lastTo)]);
  } else {
    groups.push([firstFrom, firstTo]);
    for (let i = firstTo + 1; i < lastFrom; i++) groups.push([i, i]);
    groups.push([lastFrom, lastTo]);
  }
  return groups.map(([from, to], g) => {
    const first = g === 0;
    const last = g === groups.length - 1;
    const start = first ? 0 : round3(starts[from] - clipStart);
    const end = last ? length : round3(starts[to + 1] - clipStart);
    return {
      from,
      to,
      start,
      seconds: round3(end - start),
      cutFrom: first ? clipStart : null,
      cutTo: last ? clipEnd : null,
    };
  });
}
