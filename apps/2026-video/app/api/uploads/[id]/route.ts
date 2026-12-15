import { open } from "node:fs/promises";

import { and, eq } from "drizzle-orm";

import { videos } from "@/db/schema";
import { getViewer } from "@/lib/access";
import { isUuid } from "@/lib/admin-data";
import { storageState, uploadPath } from "@/lib/storage";
import { chunkProblem, UPLOAD_CHUNK_BYTES } from "@/lib/upload-rules";
import { videoDb } from "@/lib/video-db";

/*
 * The pieces of an upload started by startUpload (app/admin/videos/actions.ts).
 *
 *   GET /api/uploads/<id>            -> { status, receivedBytes, uploadBytes }
 *   PUT /api/uploads/<id>?offset=N   body: the bytes at N (one chunk)
 *
 * Pieces must arrive in order: a PUT whose offset isn't where the file ends
 * gets 409 with the real `receivedBytes`, and the browser carries on from
 * there (that is how an interrupted upload resumes). When the last piece
 * lands the video becomes `queued` for the worker.
 *
 * Only the uploader who started the upload may send to it; everyone else
 * gets 404, like the admin pages.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

const notFound = () => json({ error: "not found" }, 404);

type Context = { params: Promise<{ id: string }> };

/** The upload, if the caller is the uploader who started it. */
async function ownUpload(id: string) {
  const viewer = await getViewer();
  if (!viewer?.isUploader || !isUuid(id)) return null;
  const [video] = await videoDb
    .select({
      id: videos.id,
      uploadedBy: videos.uploadedBy,
      status: videos.status,
      receivedBytes: videos.receivedBytes,
      uploadBytes: videos.uploadBytes,
    })
    .from(videos)
    .where(eq(videos.id, id))
    .limit(1);
  if (!video || video.uploadedBy !== viewer.username) return null;
  return video;
}

export async function GET(_request: Request, { params }: Context) {
  const video = await ownUpload((await params).id);
  if (!video) return notFound();
  return json({
    status: video.status,
    receivedBytes: video.receivedBytes,
    uploadBytes: video.uploadBytes,
  });
}

/**
 * The request body, or null when it is longer than one chunk. Reads at most
 * one chunk plus a byte, whatever Content-Length claims.
 */
async function readChunk(request: Request): Promise<Uint8Array | null> {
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

export async function PUT(request: Request, { params }: Context) {
  // Only the page itself may send pieces. Browsers always send this header;
  // a cross-site PUT would also need CORS, which this app never grants.
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") {
    return json({ error: "forbidden" }, 403);
  }

  const { id } = await params;
  const video = await ownUpload(id);
  if (!video) return notFound();
  const storage = storageState();
  if (!storage.enabled) return json({ error: storage.reason }, 503);
  if (video.status !== "uploading") {
    return json({ error: "not uploading", status: video.status }, 409);
  }

  const offsetParam = new URL(request.url).searchParams.get("offset") ?? "";
  if (!/^(0|[1-9][0-9]{0,15})$/.test(offsetParam)) {
    return json({ error: "bad offset" }, 400);
  }
  const offset = Number(offsetParam);
  if (offset !== video.receivedBytes) {
    return json({ error: "offset", receivedBytes: video.receivedBytes }, 409);
  }

  const chunk = await readChunk(request);
  if (!chunk) return json({ error: "chunk too large" }, 413);
  const problem = chunkProblem({
    offset,
    length: chunk.byteLength,
    receivedBytes: video.receivedBytes,
    uploadBytes: video.uploadBytes,
  });
  if (problem) return json({ error: problem }, 400);

  let file;
  try {
    // The id read back from the database, not the URL's.
    file = await open(uploadPath(storage.dir, video.id), "r+");
  } catch (error) {
    // Cancelled meanwhile: the row and file are gone.
    if ((error as { code?: unknown }).code === "ENOENT") return notFound();
    // Anything else may pass (permissions, disk): let the browser retry.
    return json({ error: "storage unavailable" }, 503);
  }
  try {
    // write() may write less than asked (e.g. the disk filled up); keep going
    // until the whole piece is on disk, and only then count it.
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
  } catch {
    // receivedBytes is unchanged, so the browser retries this piece.
    return json({ error: "write failed" }, 503);
  } finally {
    await file.close();
  }

  const end = offset + chunk.byteLength;
  const done = end === video.uploadBytes;
  // Only advance from where this piece started, so two requests for the same
  // piece (a retry racing the original) count it once.
  const [updated] = await videoDb
    .update(videos)
    .set({
      receivedBytes: end,
      updatedAt: new Date(),
      ...(done ? { status: "queued" as const, uploadedAt: new Date() } : {}),
    })
    .where(
      and(
        eq(videos.id, id),
        eq(videos.status, "uploading"),
        eq(videos.receivedBytes, offset),
      ),
    )
    .returning({ status: videos.status, receivedBytes: videos.receivedBytes });
  if (!updated) {
    const now = await ownUpload(id);
    if (!now) return notFound();
    return json(
      { error: "offset", receivedBytes: now.receivedBytes, status: now.status },
      409,
    );
  }
  return json(updated);
}
