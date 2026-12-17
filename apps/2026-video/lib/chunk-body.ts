import "server-only";

import type { FileHandle } from "node:fs/promises";

import { UPLOAD_CHUNK_BYTES } from "@/lib/upload-rules";

/*
 * One piece of a chunked upload (app/api/uploads, app/api/forensic): read
 * from the request, written to its place in the file.
 */

/**
 * The request body, or null when it is longer than one chunk. Reads at most
 * one chunk plus a byte, whatever Content-Length claims.
 */
export async function readChunk(request: Request): Promise<Uint8Array | null> {
  const declared = Number(request.headers.get("content-length"));
  if (declared > UPLOAD_CHUNK_BYTES) return null;
  if (!request.body) return new Uint8Array();
  const reader = request.body.getReader();
  const parts: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.byteLength;
    if (length > UPLOAD_CHUNK_BYTES) {
      await reader.cancel();
      return null;
    }
    parts.push(value);
  }
  const chunk = new Uint8Array(length);
  let at = 0;
  for (const part of parts) {
    chunk.set(part, at);
    at += part.byteLength;
  }
  return chunk;
}

/**
 * Write `chunk` at `offset`. write() may write less than asked (e.g. the
 * disk filled up); keep going until the whole piece is on disk.
 */
export async function writeAll(
  file: FileHandle,
  chunk: Uint8Array,
  offset: number,
): Promise<void> {
  let written = 0;
  while (written < chunk.byteLength) {
    const { bytesWritten } = await file.write(
      chunk,
      written,
      chunk.byteLength - written,
      offset + written,
    );
    if (bytesWritten <= 0) throw new Error("write made no progress");
    written += bytesWritten;
  }
}
