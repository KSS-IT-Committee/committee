/**
 * What a leak check (forensic_jobs.result) holds: written by the worker
 * (worker/forensic-jobs.ts), read by /admin/forensic. Types and plain
 * helpers only, so both sides can import it.
 */

export { formatDuration as clock } from "./format.ts";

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
    /** Where the matched part is, in seconds of the video. */
    from: number;
    to: number;
    /** The same in seconds of the leaked file. */
    leakFrom: number;
    leakTo: number;
    /** How surely the leak was placed in time (correlation, robust z). */
    alignment: { corr: number; z: number };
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

/** A small chance as people read it: 0.05 → "5%", 3e-9 → "10^-8 以下"; no evidence (≥ 50%) → "—". */
export function chanceText(p: number): string {
  if (!(p > 0)) return "ほぼ 0";
  if (p >= 0.5) return "—";
  if (p >= 0.01) return `${Math.round(p * 100)}%`;
  const exponent = Math.ceil(Math.log10(p));
  return `10^${exponent} 以下`;
}

export const VERDICT_TEXT: Record<ForensicVerdict, string> = {
  match: "一致",
  possible: "可能性あり（確定には足りません）",
  none: "見つかりません",
  "other-code": "記録にない透かし",
};
