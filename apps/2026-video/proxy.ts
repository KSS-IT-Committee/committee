import { slideSessionCookie } from "@kss/shared/proxy";
import type { NextRequest } from "next/server";

/**
 * Slide the shared login cookie on every page access (see
 * packages/shared/src/proxy.ts). The matcher stays in this file because
 * Next.js reads it statically.
 */
export function proxy(request: NextRequest) {
  return slideSessionCookie(request);
}

export const config = {
  // Skip Next.js internals and obvious static assets; pages and server
  // actions are what should slide the session. Upload pieces skip it too:
  // Next buffers a request's body in memory for the proxy, and they are big.
  matcher: [
    "/((?!_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt|api/uploads/).*)",
  ],
};
