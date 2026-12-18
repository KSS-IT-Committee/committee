/**
 * What a leak check (forensic_jobs.result) holds: written by the worker
 * (worker/forensic-jobs.ts), read by /admin/forensic. Types and plain
 * helpers only, so both sides can import it.
 */

import { formatDuration } from "./format.ts";

export { formatDuration as clock };

/** forensic-detect.ts Verdict, repeated so the page needs no worker code. */
export type ForensicVerdict = "match" | "possible" | "none" | "other-code";

export type ScoredViewer = {
  username: string;
  /** About how many sigmas; at most √(8 × pieces). */
  z: number;
  /** Chance of a wrong match among all candidates (an upper bound). */
  falseMatch: number;
  /** Share of patterns with the expected sign (1: all). */
  agreement: number;
  /** Seconds of the leak it took to reach a match; null if never. */
  footageSeconds: number | null;
  /** Codes this viewer was served for the matched part. */
  codes: string[];
};

export type ScoredPlayback = {
  id: string;
  username: string;
  code: string;
  createdAt: string;
  /** What was played (a clip has its own title). */
  title: string | null;
  clip: { start: number; end: number } | null;
  z: number;
  falseMatch: number;
  agreement: number;
  footageSeconds: number | null;
};

export type ForensicResult = {
  version: 1;
  leak: {
    durationSeconds: number;
    width: number;
    height: number;
    /** Only the first part of a long file is analysed. */
    analysedSeconds: number;
  };
  /** Videos compared to find which one the leak is. */
  videosTried: number;
  video: {
    id: string;
    title: string;
    /**
     * Where the matched part is, in seconds of the video; null when the
     * video was recognised but no frame could be measured.
     */
    from: number | null;
    to: number | null;
    /** The same in seconds of the leaked file. */
    leakFrom: number | null;
    leakTo: number | null;
    /** How surely the leak was placed in time (correlation, robust z). */
    alignment: { corr: number; z: number };
    /** How it was placed (results from before this was kept lack it). */
    placement?: {
      /** What found the place: the sound, or the picture's movement. */
      by: "sound" | "picture";
      /** The place is certain (clear, checked by the picture, or by the mark). */
      sure: boolean;
      /** The mark named someone here, which settles the place too. */
      confirmedByMark: boolean;
      /** How well the leak's frames are this picture (R², 1: exactly). */
      pictureFit: number;
      /** Places measured (the chance of a wrong match counts them all). */
      placesTried: number;
    };
    /** Other videos the same footage fits (checked by the picture). */
    lookalikes?: { id: string; title: string; from: number; to: number }[];
    /** Clips of the video that cover the matched part. */
    clips: { id: string; title: string; start: number; end: number }[];
  } | null;
  /** The picture's place in the leaked frame (scale < 1: filmed smaller). */
  geometry: { scaleX: number; scaleY: number; tilted: boolean } | null;
  pieces: number;
  frames: number;
  /** Viewers and playbacks scored, which the confidence accounts for. */
  candidates: number;
  verdict: ForensicVerdict;
  viewers: ScoredViewer[];
  playbacks: ScoredPlayback[];
  /** The code read without candidates (needs ~48 s of one code). */
  blind: {
    code: string | null;
    agreement: number;
    bitsSeen: number;
    playback: { id: string; username: string; createdAt: string } | null;
  };
  /** Anything worth knowing (Japanese, shown as is). */
  notes: string[];
};

/** "1:00〜1:30", or null when the range wasn't measured. */
export function rangeText(
  from: number | null,
  to: number | null,
): string | null {
  return from === null || to === null
    ? null
    : `${formatDuration(from)}〜${formatDuration(to)}`;
}

/**
 * How the leak was placed, as people read it: "音で特定・確実（透かしでも
 * 確認）", or "映像の動きで特定・不確か". Null for results from before it
 * was kept.
 */
export function placementText(
  placement: NonNullable<ForensicResult["video"]>["placement"],
): string | null {
  if (!placement) return null;
  const by = placement.by === "sound" ? "音で特定" : "映像の動きで特定";
  const sure = placement.confirmedByMark
    ? "確実（透かしでも確認）"
    : placement.sure
      ? "確実"
      : "不確か";
  return `${by}・${sure}・映像の一致 ${Math.round(Math.max(0, placement.pictureFit) * 100)}%・${placement.placesTried} か所を測定`;
}

/**
 * An upper bound on a chance, as people read it, never rounded down:
 * 0.0222 → "3% 以下", 3e-9 → "10^-8 以下"; no evidence (≥ 50%) → "—".
 */
export function chanceText(p: number): string {
  if (!(p > 0)) return "ほぼ 0";
  if (p >= 0.5) return "—";
  if (p >= 0.01) return `${Math.ceil(p * 100 - 1e-9)}% 以下`;
  const exponent = Math.ceil(Math.log10(p));
  return `10^${exponent} 以下`;
}

export const VERDICT_TEXT: Record<ForensicVerdict, string> = {
  match: "一致",
  possible: "可能性あり（確定には足りません）",
  none: "見つかりません",
  "other-code": "記録にない透かし",
};
