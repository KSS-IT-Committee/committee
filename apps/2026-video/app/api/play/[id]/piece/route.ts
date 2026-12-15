import { fromOwnPage, NO_STORE, refuse } from "@/lib/play-http";
import { WindowLimiter } from "@/lib/play-plan";
import {
  checkTicket,
  deliveryAad,
  deliveryKey,
  ticketKey,
} from "@/lib/play-token";
import {
  active1080,
  EncodersBusy,
  getPlayback,
  logPieceFetch,
  MAX_1080_PLAYBACKS,
  playableVideo,
  playbackSetup,
  touchPlayback,
  watermarkedPiece,
} from "@/lib/playback";
import { getCurrentUser } from "@/lib/session";
import { encryptBlob } from "@/lib/video-crypto";

/*
 * GET /api/play/<playback>/piece?q=<height>&i=<n>&t=<ticket>[&fast=1]
 *
 * One ~4 s piece, watermarked for the viewer and encrypted with the
 * playback's delivery key; the player's Web Worker opens it. Every request
 * that reaches a playback is logged, refused or not. docs/design.md,
 * "Watching".
 */

export const dynamic = "force-dynamic";

/** Pieces per playback per minute: ~3× real time, room for seeking. */
const pieceLimiter = new WindowLimiter(45, 60_000);
/** Pieces being prepared per playback; the player asks one at a time. */
const inFlight = new Map<string, number>();
const MAX_IN_FLIGHT = 2;

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  if (!fromOwnPage(request)) return refuse(403, "forbidden");
  const setup = playbackSetup();
  if (!setup.enabled) return refuse(503, "disabled");

  const { id } = await params;
  const url = new URL(request.url);
  if (
    !checkTicket(
      ticketKey(setup.master),
      id,
      url.searchParams.get("t"),
      Date.now(),
    )
  ) {
    return refuse(403, "ticket");
  }
  const quality = Number(url.searchParams.get("q"));
  const index = Number(url.searchParams.get("i"));
  if (!Number.isInteger(quality) || !Number.isInteger(index) || index < 0) {
    return refuse(400, "bad-request");
  }

  const [user, playback] = await Promise.all([
    getCurrentUser(),
    getPlayback(id),
  ]);
  if (!playback || !user || user.username !== playback.username) {
    return refuse(404, "not-found");
  }

  const log = (status: number, extra: object = {}) =>
    logPieceFetch({
      sessionId: playback.id,
      username: playback.username,
      videoId: playback.videoId,
      quality,
      pieceIndex: index,
      status,
      ...extra,
    });

  if (playback.endedAt) {
    await log(409);
    return refuse(409, playback.endReason ?? "ended");
  }
  const video = await playableVideo(user.username, playback.videoId);
  const rendition = video?.renditions.find((r) => r.quality === quality);
  if (!video || !rendition || index >= rendition.segmentSeconds.length) {
    await log(404);
    return refuse(404, "not-found");
  }
  if (!pieceLimiter.take(playback.id, Date.now())) {
    await log(429);
    return refuse(429, "rate");
  }
  if (
    quality >= 1080 &&
    playback.quality < 1080 &&
    (await active1080(playback.id)) >= MAX_1080_PLAYBACKS
  ) {
    await log(429);
    return refuse(429, "busy-1080");
  }
  const running = inFlight.get(playback.id) ?? 0;
  if (running >= MAX_IN_FLIGHT) {
    await log(429);
    return refuse(429, "rate");
  }

  inFlight.set(playback.id, running + 1);
  try {
    await touchPlayback(playback.id, quality);
    const piece = await watermarkedPiece({
      setup,
      video,
      playback,
      quality,
      index,
      mode: url.searchParams.get("fast") === "1" ? "fast" : "normal",
    });
    const body = encryptBlob(
      deliveryKey(setup.master, playback.id),
      deliveryAad(playback.id, quality, index),
      piece.data,
    );
    await log(200, {
      cacheHit: piece.cacheHit,
      mode: piece.mode,
      watermarkCode: piece.code,
      bytes: body.length,
      tookMs: piece.tookMs,
    });
    return new Response(new Uint8Array(body), {
      headers: { ...NO_STORE, "Content-Type": "application/octet-stream" },
    });
  } catch (error) {
    if (!(error instanceof EncodersBusy)) {
      console.error("piece failed", { id: playback.id, quality, index, error });
    }
    await log(503);
    return refuse(503, error instanceof EncodersBusy ? "busy" : "unavailable");
  } finally {
    const left = (inFlight.get(playback.id) ?? 1) - 1;
    if (left > 0) inFlight.set(playback.id, left);
    else inFlight.delete(playback.id);
  }
}
