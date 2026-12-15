import { fromOwnPage, json, refuse } from "@/lib/play-http";
import { defaultQuality, pieceStarts } from "@/lib/play-plan";
import { deliveryKey, makeTicket, ticketKey } from "@/lib/play-token";
import {
  openPlayback,
  playableVideo,
  playbackSetup,
  sizeTiming,
} from "@/lib/playback";
import { getCurrentUser } from "@/lib/session";
import { pieceMimeType } from "@/lib/watermark";

/*
 * POST /api/play  { videoId, quality? }  -> start a playback
 *
 * Called by the player's Web Worker (components/player/piece-worker.ts). The
 * answer holds what the player needs to fetch pieces: the playback id, a
 * ticket, the delivery key (which only the worker keeps), and each size's
 * piece times. Opening a playback ends the user's other open one.
 * docs/design.md, "Watching".
 */

export const dynamic = "force-dynamic";

export async function POST(request: Request) {
  if (!fromOwnPage(request)) return refuse(403, "forbidden");
  const setup = playbackSetup();
  if (!setup.enabled) return refuse(503, "disabled");

  const user = await getCurrentUser();
  if (!user) return refuse(404, "not-found");

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return refuse(400, "bad-request");
  }
  if (typeof body !== "object" || body === null) {
    return refuse(400, "bad-request");
  }
  const { videoId, quality: asked } = body as {
    videoId?: unknown;
    quality?: unknown;
  };
  if (typeof videoId !== "string") return refuse(400, "bad-request");
  const video = await playableVideo(user.username, videoId);
  if (!video) return refuse(404, "not-found");

  const qualities = video.renditions.map((r) => r.quality);
  const wanted =
    typeof asked === "number" && qualities.includes(asked)
      ? asked
      : defaultQuality(qualities);
  const lower = qualities.filter((q) => q < 1080);

  let timings;
  try {
    timings = await Promise.all(
      video.renditions.map((r) => sizeTiming(setup, video, r.quality)),
    );
  } catch (error) {
    console.error("play: reading piece timing failed", error);
    return refuse(503, "unavailable");
  }

  // 1080p is admitted here, under the same lock as upgrades (lib/playback).
  const { playback, downgraded } = await openPlayback({
    username: user.username,
    videoId: video.id,
    quality: wanted,
    fallback: lower.length > 0 ? Math.max(...lower) : null,
    userAgent: request.headers.get("user-agent"),
  });

  return json({
    sessionId: playback.id,
    key: deliveryKey(setup.master, playback.id).toString("base64"),
    ticket: makeTicket(ticketKey(setup.master), playback.id, Date.now()),
    title: video.title,
    duration: video.durationSeconds,
    quality: playback.quality,
    notice: downgraded
      ? "1080p は混み合っているため、画質を下げて再生します"
      : null,
    mime: pieceMimeType(timings.some((t) => t.hasAudio)),
    renditions: video.renditions.map((r, i) => ({
      quality: r.quality,
      width: r.width,
      height: r.height,
      starts: pieceStarts(r.segmentSeconds),
      seconds: r.segmentSeconds,
      offset: timings[i].start,
    })),
  });
}
