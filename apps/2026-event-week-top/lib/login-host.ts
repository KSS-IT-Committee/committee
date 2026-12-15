import { SITE_URL } from "./site";

/**
 * The shared login also answers on a neutral host (login.kss-it.com in
 * production, set by LOGIN_ONLY_HOST), so sites outside the 2026 namespace
 * (video.kss-it.com, later years) don't send people through "2026" to log in.
 * That host serves this same app, but only the login itself: every other page
 * request there is sent to the same path on SITE_URL, so the festival site
 * doesn't also appear under the login address.
 *
 * Kept on the login host:
 * - /login, including its server actions (POSTs to /login);
 * - /api/*, e.g. /api/session, which PR previews call on LOGIN_ORIGIN;
 * - anything that isn't a GET/HEAD (server actions, form posts);
 * - files (a path whose last segment has an extension): images, icons.
 *
 * Unset LOGIN_ONLY_HOST (local dev, vvps, previews) turns this off.
 */
export function loginHostRedirect(
  host: string | null,
  pathname: string,
  search: string,
  method: string,
): string | null {
  const loginHost = process.env.LOGIN_ONLY_HOST;
  if (!loginHost || !host) return null;
  if (host.toLowerCase() !== loginHost.toLowerCase()) return null;
  if (method !== "GET" && method !== "HEAD") return null;
  if (pathname === "/login" || pathname.startsWith("/login/")) return null;
  if (pathname.startsWith("/api/")) return null;
  const lastSegment = pathname.slice(pathname.lastIndexOf("/") + 1);
  if (lastSegment.includes(".")) return null;
  return `${SITE_URL}${pathname}${search}`;
}
