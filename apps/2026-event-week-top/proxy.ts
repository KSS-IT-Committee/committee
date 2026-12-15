import { slideSessionCookie } from "@kss/shared/proxy";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

import { loginHostRedirect } from "@/lib/login-host";

/**
 * Slide the shared login cookie on every page access (see
 * packages/shared/src/proxy.ts), and keep the login-only host (LOGIN_ONLY_HOST,
 * see lib/login-host.ts) to the login page. The matcher stays in this file
 * because Next.js reads it statically.
 */
export function proxy(request: NextRequest) {
  const target = loginHostRedirect(
    request.headers.get("host"),
    request.nextUrl.pathname,
    request.nextUrl.search,
    request.method,
  );
  if (target) return NextResponse.redirect(target, 308);
  return slideSessionCookie(request);
}

export const config = {
  // Skip Next.js internals and obvious static assets; pages and server
  // actions are what should slide the session.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt).*)",
  ],
};
