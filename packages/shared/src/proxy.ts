import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import {
  readSessionToken,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from "./session-cookie";

/**
 * Re-stamp the session cookie's Max-Age on every page access so the cookie
 * lifetime slides together with the DB-side expiry (./session.ts renews the
 * row; without this the cookie would hard-expire one TTL after login no matter
 * how active the user is). No DB access here on purpose: the DB row stays
 * authoritative — re-stamping a cookie whose session row is gone just keeps
 * sending a token that no longer matches anything.
 *
 * A token that only arrives in the pre-rename cookie is re-stamped under the
 * current name, which moves the session over without a new login.
 *
 * Each app's `proxy.ts` calls this from its own `proxy` function and keeps its
 * `config.matcher` inline, because Next.js reads the matcher statically from
 * that file.
 */
export function slideSessionCookie(request: NextRequest): NextResponse {
  const response = NextResponse.next();
  const token = readSessionToken(request.cookies);
  if (token) {
    response.cookies.set(SESSION_COOKIE_NAME, token, sessionCookieOptions());
  }
  return response;
}
