import { finiteOrNull, fromOwnPage, json, refuse } from "@/lib/play-http";
import { makeTicket, ticketKey } from "@/lib/play-token";
import { getPlayback, playbackSetup, recordHeartbeat } from "@/lib/playback";
import { getCurrentUser } from "@/lib/session";

/*
 * POST /api/play/<playback>/beat  { position, buffered, playing }
 *
 * The player's heartbeat, every ~15 s: records where it is (step 6 compares
 * heartbeats with piece fetches) and returns a fresh ticket, so pieces stop
 * soon after the player does. 409 when the playback was replaced by a newer
 * one. docs/design.md, "Watching".
 */

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  if (!fromOwnPage(request)) return refuse(403, "forbidden");
  const setup = playbackSetup();
  if (!setup.enabled) return refuse(503, "disabled");

  const { id } = await params;
  const [user, playback] = await Promise.all([
    getCurrentUser(),
    getPlayback(id),
  ]);
  if (!playback || !user || user.username !== playback.username) {
    return refuse(404, "not-found");
  }
  if (playback.endedAt) return refuse(409, playback.endReason ?? "ended");

  let parsed: unknown = null;
  try {
    parsed = await request.json();
  } catch {
    // No telemetry: still a heartbeat.
  }
  const body = (
    typeof parsed === "object" && parsed !== null ? parsed : {}
  ) as {
    position?: unknown;
    buffered?: unknown;
    playing?: unknown;
  };
  // Only an open playback is refreshed; replaced meanwhile → no ticket.
  const refused = await recordHeartbeat(playback.id, {
    position: finiteOrNull(body.position),
    buffered: finiteOrNull(body.buffered),
    playing: body.playing === true,
  });
  if (refused) return refuse(refused.status, refused.reason);
  return json({
    ticket: makeTicket(ticketKey(setup.master), playback.id, Date.now()),
  });
}
