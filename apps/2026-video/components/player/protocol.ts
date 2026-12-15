/**
 * Messages between the player (Player.tsx, main thread) and its Web Worker
 * (piece-worker.ts). The worker does all network traffic and holds the
 * delivery key; the main thread only ever sees decrypted fMP4 pieces.
 */

export type RenditionInfo = {
  quality: number;
  width: number;
  height: number;
  /** Start of every piece, seconds from the video's start. */
  starts: number[];
  seconds: number[];
  /** Where the size's first piece starts on the stored timeline. */
  offset: number;
};

/** POST /api/play's answer without the secrets (key, ticket). */
export type PlayInfo = {
  sessionId: string;
  title: string;
  duration: number | null;
  /** A clip (切り出し): the timeline ends exactly at `duration`. */
  clip: boolean;
  quality: number;
  notice: string | null;
  mime: string;
  renditions: RenditionInfo[];
};

export type ToWorker =
  | { type: "start"; videoId: string; quality: number | null }
  | {
      type: "piece";
      id: number;
      quality: number;
      index: number;
      fast: boolean;
    }
  | {
      type: "beat";
      position: number;
      buffered: number;
      playing: boolean;
    };

export type FromWorker =
  | { type: "started"; info: PlayInfo }
  | { type: "start-failed"; status: number; reason: string }
  | { type: "piece"; id: number; data: ArrayBuffer }
  | { type: "piece-failed"; id: number; status: number; reason: string }
  | { type: "ended"; reason: string };
