/**
 * Encryption at rest for converted videos (docs/design.md). Shared by the
 * conversion worker and, in step 5, the player's server side; Node built-ins
 * only, no `@/` alias or `server-only`.
 *
 * - VIDEO_MASTER_KEY: 32 random bytes (base64), from the ansible vault.
 * - Each video gets its own random 32-byte data key. It is stored in the
 *   database "wrapped": AES-256-GCM encrypted with the master key, bound to
 *   the video id, so a key row copied onto another video doesn't open it.
 * - Each ~4 s piece is AES-256-GCM encrypted with the data key and a fresh
 *   12-byte nonce. The additional data binds the video id, height and piece
 *   number, so pieces can't be swapped or reordered without failing.
 *
 * Blob layout (wrapped key and pieces alike): nonce(12) | ciphertext | tag(16).
 *
 * Playback (step 5) derives further keys from the master key with
 * `deriveKey` instead of storing them: the per-viewer cache key, the
 * piece-ticket signing key and the per-playback delivery keys.
 */

import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from "node:crypto";

const KEY_BYTES = 32;
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

/** Extra bytes encryption adds to every piece. */
export const SEGMENT_OVERHEAD_BYTES = NONCE_BYTES + TAG_BYTES;

/** The master key from its base64 form; throws unless it is 32 bytes. */
export function parseMasterKey(base64: string | undefined): Buffer {
  if (!base64) throw new Error("VIDEO_MASTER_KEY is not set");
  const text = base64.trim();
  // Buffer.from silently skips junk, so check the text itself first: 32 bytes
  // are 43 base64 characters plus one "=".
  if (!/^[A-Za-z0-9+/]{43}=?$/.test(text)) {
    throw new Error("VIDEO_MASTER_KEY must be base64 of exactly 32 bytes");
  }
  return Buffer.from(text, "base64");
}

export function newDataKey(): Buffer {
  return randomBytes(KEY_BYTES);
}

function seal(key: Buffer, aad: string, plaintext: Buffer): Buffer {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]);
}

function open(key: Buffer, aad: string, sealed: Buffer): Buffer {
  if (sealed.length < NONCE_BYTES + TAG_BYTES) {
    throw new Error("encrypted data is too short");
  }
  const nonce = sealed.subarray(0, NONCE_BYTES);
  const tag = sealed.subarray(sealed.length - TAG_BYTES);
  const body = sealed.subarray(NONCE_BYTES, sealed.length - TAG_BYTES);
  const decipher = createDecipheriv("aes-256-gcm", key, nonce);
  decipher.setAAD(Buffer.from(aad, "utf8"));
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(body), decipher.final()]);
}

const keyAad = (videoId: string) => `kss-video:key:${videoId}`;

export function segmentAad(
  videoId: string,
  height: number,
  index: number,
): string {
  return `kss-video:segment:${videoId}:${height}:${index}`;
}

/** The data key wrapped by the master key, as base64 for the database. */
export function wrapDataKey(
  master: Buffer,
  videoId: string,
  dataKey: Buffer,
): string {
  if (dataKey.length !== KEY_BYTES) throw new Error("bad data key");
  return seal(master, keyAad(videoId), dataKey).toString("base64");
}

export function unwrapDataKey(
  master: Buffer,
  videoId: string,
  wrapped: string,
): Buffer {
  const key = open(master, keyAad(videoId), Buffer.from(wrapped, "base64"));
  if (key.length !== KEY_BYTES) throw new Error("bad data key");
  return key;
}

export function encryptSegment(
  dataKey: Buffer,
  aad: string,
  plaintext: Buffer,
): Buffer {
  return seal(dataKey, aad, plaintext);
}

export function decryptSegment(
  dataKey: Buffer,
  aad: string,
  sealed: Buffer,
): Buffer {
  return open(dataKey, aad, sealed);
}

/**
 * A 32-byte key for one purpose, derived from the master key (HMAC-SHA256),
 * so playback needs no other secret. Different purposes give unrelated keys.
 */
export function deriveKey(master: Buffer, purpose: string): Buffer {
  return createHmac("sha256", master)
    .update(`kss-video:derive:${purpose}`)
    .digest();
}

/**
 * AES-256-GCM with the given additional data, in the blob layout above. Used
 * for the per-viewer cache and for delivery to the browser, whose Web Worker
 * opens it with WebCrypto (which expects exactly ciphertext | tag after the
 * nonce).
 */
export function encryptBlob(
  key: Buffer,
  aad: string,
  plaintext: Buffer,
): Buffer {
  return seal(key, aad, plaintext);
}

export function decryptBlob(key: Buffer, aad: string, sealed: Buffer): Buffer {
  return open(key, aad, sealed);
}
