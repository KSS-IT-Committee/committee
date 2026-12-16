import { fromOwnPage, NO_STORE, refuse } from "@/lib/play-http";
import { WindowLimiter } from "@/lib/play-plan";
import {
  deliveryAad,
  deliveryKey,
  ticketKey,
  ticketProblem,
} from "@/lib/play-token";
import {
  claimPiece,
  EncodersBusy,
  getPlayback,
  logPieceFetch,
  noteServedQuality,
  plannedPieces,
  playableVideo,
  playbackSetup,
  watermarkedPiece,
} from "@/lib/playback";
import { getCurrentUser } from "@/lib/session";
import { encryptBlob } from "@/lib/video-crypto";

/*
 * GET /api/play/<playback>/piece?q=<height>&i=<n>&t=<ticket>[&fast=1]
 *
 * One ~4 s piece, watermarked for the viewer and encrypted with the
 * playback's delivery key; the player's Web Worker opens it. Every request
 * from a logged-in user is logged, refused or not (piece_fetches), with
 * why it was refused and where the player last said it was: the worker
 * reads that log for warnings and blocks (worker/alerts.ts). docs/
 * design.md, "Watching" and "Warnings and blocks".
 */

export const dynamic = "force-dynamic";

/** Pieces per playback per minute: ~3× real time, room for seeking. */
const pieceLimiter = new WindowLimiter(45, 60_000);
/** Pieces being prepared per playback; the player asks one at a time. */
const inFlight = new Map<string, number>();
const MAX_IN_FLIGHT = 2;

type Context = { params: Promise<{ id: string }> };

const SMALLINT_MAX = 32_767;
const INTEGER_MAX = 2_147_483_647;

/** A non-negative whole number up to `max` from a query value, else null. */
function wholeNumber(value: string | null, max: number): number | null {
  if (value === null || !/^\d{1,10}$/.test(value)) return null;
  const n = Number(value);
  return n <= max ? n : null;
}

export async function GET(request: Request, { params }: Context) {
  // Logged as the request's time, not when its line is written after the
  // piece was made: the detectors read the order requests came in.
  const requestedAt = new Date();
  const setup = playbackSetup();
  if (!setup.enabled) return refuse(503, "disabled");
  // Nobody to log a refusal against without a login.
  const user = await getCurrentUser();
  if (!user) return refuse(404, "not-found");

  const { id } = await params;
  const url = new URL(request.url);
  const quality = wholeNumber(url.searchParams.get("q"), SMALLINT_MAX);
  const index = wholeNumber(url.searchParams.get("i"), INTEGER_MAX);
  // Only the user's own playback is named in their log lines.
  const found = await getPlayback(id);
  const playback = found?.username === user.username ? found : null;

  // Where the player last said it was, and how long ago.
  const beatAge = playback?.lastHeartbeatAt
    ? Math.max(0, (Date.now() - playback.lastHeartbeatAt.getTime()) / 1000)
    : null;
  let pieceStart: number | null = null;
  const log = (status: number, extra: object = {}) =>
    logPieceFetch({
      sessionId: playback?.id ?? null,
      username: user.username,
      videoId: playback?.videoId ?? null,
      quality,
      pieceIndex: index,
      status,
      pieceStartSeconds: pieceStart,
      reportedPositionSeconds: playback?.positionSeconds ?? null,
      beatAgeSeconds: beatAge,
      beatCount: playback?.heartbeats ?? null,
      createdAt: requestedAt,
      ...extra,
    });
  /** Refuse with `reason`; `logged` is what the log keeps, if more exact. */
  const refuseLogged = async (
    status: number,
    reason: string,
    logged: string = reason,
  ) => {
    await log(status, { reason: logged.slice(0, 24) });
    return refuse(status, reason);
  };

  if (!fromOwnPage(request)) {
    // A browser always says where a request came from: `cross-site` is
    // another site sending the viewer here (it carries their cookie), so it
    // is logged but counts against nobody. No header at all is not a browser.
    const site = request.headers.get("sec-fetch-site");
    return refuseLogged(403, "forbidden", site ? "cross-site" : "forbidden");
  }
  if (quality === null || quality === 0 || index === null) {
    return refuseLogged(400, "bad-request");
  }
  if (!playback) return refuseLogged(404, "not-found");
  const problem = ticketProblem(
    ticketKey(setup.master),
    playback.id,
    url.searchParams.get("t"),
    Date.now(),
  );
  // The player renews either kind the same way; the log tells them apart.
  if (problem) return refuseLogged(403, "ticket", `ticket-${problem}`);
  if (playback.endedAt) {
    return refuseLogged(409, playback.endReason ?? "ended");
  }
  // The video (or clip) was deleted under an open playback.
  if (playback.videoId === null) return refuseLogged(409, "deleted");
  const video = await playableVideo(user.username, playback.videoId);
  const rendition = video?.renditions.find((r) => r.quality === quality);
  // Only the pieces of what is watched: a clip's range and nothing else.
  const piece =
    video && rendition ? plannedPieces(video, rendition)[index] : undefined;
  if (!video || !piece) return refuseLogged(404, "not-found");
  pieceStart = piece.start;
  if (!pieceLimiter.take(playback.id, Date.now())) {
    return refuseLogged(429, "rate");
  }
  const running = inFlight.get(playback.id) ?? 0;
  if (running >= MAX_IN_FLIGHT) return refuseLogged(429, "rate", "parallel");

  inFlight.set(playback.id, running + 1);
  try {
    // Still open (it may have been replaced while we looked), and a 1080p
    // reservation if needed; only then any cache or encoder work.
    const refused = await claimPiece(playback.id, quality);
    if (refused) return await refuseLogged(refused.status, refused.reason);
    const served = await watermarkedPiece({
      setup,
      video,
      playback,
      quality,
      index,
      piece,
      mode: url.searchParams.get("fast") === "1" ? "fast" : "normal",
    });
    const body = encryptBlob(
      deliveryKey(setup.master, playback.id),
      deliveryAad(playback.id, quality, index),
      served.data,
    );
    await noteServedQuality(playback.id, quality);
    await log(200, {
      cacheHit: served.cacheHit,
      mode: served.mode,
      watermarkCode: served.code,
      bytes: body.length,
      tookMs: served.tookMs,
    });
    return new Response(new Uint8Array(body), {
      headers: { ...NO_STORE, "Content-Type": "application/octet-stream" },
    });
  } catch (error) {
    if (!(error instanceof EncodersBusy)) {
      console.error("piece failed", { id: playback.id, quality, index, error });
    }
    const reason = error instanceof EncodersBusy ? "busy" : "unavailable";
    await log(503, { reason });
    return refuse(503, reason);
  } finally {
    const left = (inFlight.get(playback.id) ?? 1) - 1;
    if (left > 0) inFlight.set(playback.id, left);
    else inFlight.delete(playback.id);
  }
}
