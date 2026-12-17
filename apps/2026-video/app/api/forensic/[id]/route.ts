import { open } from "node:fs/promises";

import { and, eq } from "drizzle-orm";

import { forensicJobs } from "@/db/schema";
import { getViewer } from "@/lib/access";
import { isUuid } from "@/lib/admin-data";
import { readChunk, writeAll } from "@/lib/chunk-body";
import { forensicPath, storageState } from "@/lib/storage";
import { chunkProblem } from "@/lib/upload-rules";
import { videoDb } from "@/lib/video-db";

/*
 * The pieces of a leaked copy sent for checking, started by startForensic
 * (app/admin/forensic/actions.ts). The same protocol as /api/uploads/<id>:
 *
 *   GET /api/forensic/<id>            -> { status, stage, receivedBytes, uploadBytes }
 *   PUT /api/forensic/<id>?offset=N   body: the bytes at N (one chunk)
 *
 * When the last piece lands the check becomes `queued` for the worker. Any
 * uploader may read a check's status (as its page shows it to all of them);
 * only the uploader who started it may send. Everyone else gets 404.
 */

export const dynamic = "force-dynamic";

const NO_STORE = { "Cache-Control": "private, no-store" };

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

const notFound = () => json({ error: "not found" }, 404);

type Context = { params: Promise<{ id: string }> };

/** The check, if the caller may see it (`mine`: and started it). */
async function findCheck(id: string, mine: boolean) {
  const viewer = await getViewer();
  if (!viewer?.isUploader || !isUuid(id)) return null;
  const [job] = await videoDb
    .select({
      id: forensicJobs.id,
      requestedBy: forensicJobs.requestedBy,
      status: forensicJobs.status,
      stage: forensicJobs.stage,
      receivedBytes: forensicJobs.receivedBytes,
      uploadBytes: forensicJobs.uploadBytes,
    })
    .from(forensicJobs)
    .where(eq(forensicJobs.id, id))
    .limit(1);
  if (!job || (mine && job.requestedBy !== viewer.username)) return null;
  return job;
}

export async function GET(_request: Request, { params }: Context) {
  const job = await findCheck((await params).id, false);
  if (!job) return notFound();
  return json({
    status: job.status,
    stage: job.stage,
    receivedBytes: job.receivedBytes,
    uploadBytes: job.uploadBytes,
  });
}

export async function PUT(request: Request, { params }: Context) {
  const site = request.headers.get("sec-fetch-site");
  if (site !== null && site !== "same-origin") {
    return json({ error: "forbidden" }, 403);
  }
  const { id } = await params;
  const job = await findCheck(id, true);
  if (!job) return notFound();
  const storage = storageState();
  if (!storage.enabled) return json({ error: storage.reason }, 503);
  if (job.status !== "uploading") {
    return json({ error: "not uploading", status: job.status }, 409);
  }

  const offsetParam = new URL(request.url).searchParams.get("offset") ?? "";
  if (!/^(0|[1-9][0-9]{0,15})$/.test(offsetParam)) {
    return json({ error: "bad offset" }, 400);
  }
  const offset = Number(offsetParam);
  if (offset !== job.receivedBytes) {
    return json({ error: "offset", receivedBytes: job.receivedBytes }, 409);
  }
  const chunk = await readChunk(request);
  if (!chunk) return json({ error: "chunk too large" }, 413);
  const problem = chunkProblem({
    offset,
    length: chunk.byteLength,
    receivedBytes: job.receivedBytes,
    uploadBytes: job.uploadBytes,
  });
  if (problem) return json({ error: problem }, 400);

  let file;
  try {
    file = await open(forensicPath(storage.dir, job.id), "r+");
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return notFound();
    return json({ error: "storage unavailable" }, 503);
  }
  try {
    await writeAll(file, chunk, offset);
  } catch {
    return json({ error: "write failed" }, 503);
  } finally {
    await file.close();
  }

  const end = offset + chunk.byteLength;
  const done = end === job.uploadBytes;
  const [updated] = await videoDb
    .update(forensicJobs)
    .set({
      receivedBytes: end,
      updatedAt: new Date(),
      ...(done ? { status: "queued" } : {}),
    })
    .where(
      and(
        eq(forensicJobs.id, id),
        eq(forensicJobs.status, "uploading"),
        eq(forensicJobs.receivedBytes, offset),
      ),
    )
    .returning({
      status: forensicJobs.status,
      receivedBytes: forensicJobs.receivedBytes,
    });
  if (!updated) {
    const now = await findCheck(id, true);
    if (!now) return notFound();
    return json(
      { error: "offset", receivedBytes: now.receivedBytes, status: now.status },
      409,
    );
  }
  return json(updated);
}
