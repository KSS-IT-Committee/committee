/**
 * Shared session-cookie contract for the 2026 KSS-IT apps.
 *
 * Lives in the shared library (packages/shared) and is re-exported by each
 * app's lib/session-cookie.ts. It is imported by proxy.ts, so it must not
 * pull in server-only modules or the database client.
 *
 * Environment:
 * - SESSION_COOKIE_DOMAIN — "kss-it.com" in production, so the cookie is
 *   shared by every app and PR preview under that domain: the 2026 festival
 *   apps (*.2026.kss-it.com) and video.kss-it.com. Leave it unset for local
 *   dev and vvps: a host-only cookie on 127.0.0.1 is still sent to every port,
 *   so cross-app login keeps working there.
 * - SESSION_TTL_SECONDS — session lifetime, default 2 days. Expiry slides on
 *   access: proxy.ts re-stamps the cookie and lib/session.ts renews the DB
 *   row, so a session only dies after a full TTL without any access.
 * - LOGIN_ORIGIN — where event-week-top's /login page lives:
 *   "https://login.kss-it.com" in production (the cookie domain's own apex,
 *   kss-it.com, is the committee site), "http://localhost:3000" in local dev.
 *   Unset, it falls back to https://<SESSION_COOKIE_DOMAIN>.
 */

/**
 * The cookie was renamed from `kss_session` when its Domain widened from
 * 2026.kss-it.com to kss-it.com (December 2026). Keeping the old name would
 * leave two same-named cookies with different Domains in the browser, and the
 * server cannot tell which one it got. The old cookie is still READ as a
 * fallback (see readSessionToken) so nobody is logged out by the switch; it is
 * never written again and expires on its own within one session TTL.
 */
export const SESSION_COOKIE_NAME = "kss_auth";

/** Pre-rename cookie name. Read-only fallback; remove after 2027-01-01. */
export const LEGACY_SESSION_COOKIE_NAME = "kss_session";

type CookieReader = {
  get(name: string): { value: string } | undefined;
};

/**
 * The session token from the request's cookies: the current cookie, else the
 * pre-rename one. Works on `request.cookies` (proxy) and `await cookies()`.
 */
export function readSessionToken(cookies: CookieReader): string | undefined {
  return (
    cookies.get(SESSION_COOKIE_NAME)?.value ||
    cookies.get(LEGACY_SESSION_COOKIE_NAME)?.value ||
    undefined
  );
}

/**
 * Absolute URL of the shared /login page (hosted by event-week-top). Every
 * app links here: `<LOGIN_ORIGIN>/login`, else `https://<SESSION_COOKIE_DOMAIN>/login`,
 * else a relative `/login` (correct on event-week-top itself).
 */
export function getLoginBaseUrl(): string {
  const origin = process.env.LOGIN_ORIGIN;
  if (origin) return `${origin.replace(/\/$/, "")}/login`;
  const domain = process.env.SESSION_COOKIE_DOMAIN;
  if (domain) return `https://${domain}/login`;
  return "/login";
}

export const DEFAULT_SESSION_TTL_SECONDS = 60 * 60 * 24 * 2;

export function getSessionTtlSeconds(): number {
  const raw = process.env.SESSION_TTL_SECONDS;
  if (!raw) return DEFAULT_SESSION_TTL_SECONDS;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    return DEFAULT_SESSION_TTL_SECONDS;
  }
  return parsed;
}

export type SessionCookieOptions = {
  httpOnly: true;
  secure: boolean;
  sameSite: "lax";
  path: "/";
  maxAge: number;
  domain?: string;
};

export function sessionCookieOptions(): SessionCookieOptions {
  const domain = process.env.SESSION_COOKIE_DOMAIN;
  return {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    path: "/",
    maxAge: getSessionTtlSeconds(),
    ...(domain ? { domain } : {}),
  };
}
