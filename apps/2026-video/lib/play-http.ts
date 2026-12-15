import "server-only";

/** Shared bits of the app/api/play/ routes. */

export const NO_STORE = { "Cache-Control": "private, no-store" };

export function json(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

/** Refusals carry a short machine-readable reason for the player. */
export function refuse(status: number, reason: string): Response {
  return json({ error: reason }, status);
}

/**
 * Only the player's own requests: browsers mark every fetch with
 * `Sec-Fetch-Site`, and the player's are `same-origin`. A missing header
 * (curl, download tools) is refused too. Deters, doesn't prevent: anyone can
 * set headers by hand (docs/design.md).
 */
export function fromOwnPage(request: Request): boolean {
  return request.headers.get("sec-fetch-site") === "same-origin";
}

/** A finite number from untrusted JSON, else null. */
export function finiteOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}
