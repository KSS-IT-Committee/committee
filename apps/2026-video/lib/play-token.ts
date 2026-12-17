/**
 * Secrets of one playback, all derived from VIDEO_MASTER_KEY (nothing extra
 * to store or configure). Pure functions of their inputs, so they are
 * unit-tested; docs/design.md ("Watching") explains how they fit together.
 *
 * - Ticket: `<expiry>.<hmac>` over the playback id. Every piece request
 *   carries one; the player gets a fresh one with each heartbeat, so pieces
 *   stop when the player stops beating.
 * - Delivery key: AES-256 key that wraps the pieces sent to this playback,
 *   handed to the player's Web Worker only.
 * - Viewer key: a keyed hash of the username, used in cache paths so
 *   usernames never appear on disk.
 * - Code: the short code burned into the watermark next to the username.
 * - Watermark seeds: where the watermark jumps to, per playback.
 */

import { createHmac, randomInt, timingSafeEqual } from "node:crypto";

import { deriveKey } from "./video-crypto.ts";

/** How long a ticket lasts; the player beats every 15 s. */
export const TICKET_SECONDS = 90;

function mac(key: Buffer, text: string): Buffer {
  return createHmac("sha256", key).update(text).digest();
}

export function ticketKey(master: Buffer): Buffer {
  return deriveKey(master, "ticket");
}

export function makeTicket(
  key: Buffer,
  sessionId: string,
  nowMs: number,
): string {
  const expires = Math.floor(nowMs / 1000) + TICKET_SECONDS;
  const sig = mac(key, `${sessionId}.${expires}`).toString("base64url");
  return `${expires}.${sig}`;
}

/**
 * What is wrong with `ticket`, or null when it was made for this playback
 * and has not expired. `expired`: ours, but too old (a player whose
 * heartbeat lagged, e.g. after sleep). `forged`: missing, malformed or not
 * signed by us for this playback — the player never sends one of those
 * (step 6 counts both, lib/alert-rules.ts).
 */
export function ticketProblem(
  key: Buffer,
  sessionId: string,
  ticket: string | null,
  nowMs: number,
): "expired" | "forged" | null {
  const match = /^(\d{10})\.([A-Za-z0-9_-]{43})$/.exec(ticket ?? "");
  if (!match) return "forged";
  const expires = Number(match[1]);
  const want = mac(key, `${sessionId}.${expires}`);
  const got = Buffer.from(match[2], "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) {
    return "forged";
  }
  return expires * 1000 < nowMs ? "expired" : null;
}

/** Whether `ticket` was made for this playback and has not expired. */
export function checkTicket(
  key: Buffer,
  sessionId: string,
  ticket: string | null,
  nowMs: number,
): boolean {
  return ticketProblem(key, sessionId, ticket, nowMs) === null;
}

/** The key the pieces of one playback are sent under. */
export function deliveryKey(master: Buffer, sessionId: string): Buffer {
  return mac(deriveKey(master, "delivery"), sessionId);
}

/** Additional data of one delivered piece: it can't be replayed elsewhere. */
export function deliveryAad(
  sessionId: string,
  quality: number,
  index: number,
): string {
  return `kss-video:delivery:${sessionId}:${quality}:${index}`;
}

/** Keyed hash of a username for cache paths (32 hex characters). */
export function viewerKey(master: Buffer, username: string): string {
  return mac(deriveKey(master, "viewer"), username)
    .toString("hex")
    .slice(0, 32);
}

export function cacheKey(master: Buffer): Buffer {
  return deriveKey(master, "cache");
}

/** Additional data of a cached piece: viewer, video, size, piece and mode. */
export function cacheAad(
  videoId: string,
  viewer: string,
  quality: number,
  index: number,
  mode: string,
): string {
  return `kss-video:cache:${videoId}:${viewer}:${quality}:${index}:${mode}`;
}

// Crockford's base32 without I, L, O and U: easy to read off a screenshot.
export const CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CODE_LENGTH = 6;

export function newPlaybackCode(): string {
  let code = "";
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
  }
  return code;
}

export type WatermarkSeeds = { ax: number; bx: number; ay: number; by: number };

/**
 * Where a playback's watermark jumps to: four numbers in 1..100 from which
 * lib/watermark.ts computes a position for every few seconds. Derived from
 * the playback id, so every piece of one playback agrees without storing
 * them, and other playbacks jump elsewhere.
 */
export function watermarkSeeds(
  master: Buffer,
  sessionId: string,
): WatermarkSeeds {
  const bytes = mac(deriveKey(master, "watermark"), sessionId);
  const pick = (at: number) => 1 + (bytes.readUInt16BE(at) % 100);
  return { ax: pick(0), bx: pick(2), ay: pick(4), by: pick(6) };
}
