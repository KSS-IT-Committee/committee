"use client";

import { type MouseEvent } from "react";

type LoginLinkProps = {
  /** From getLoginBaseUrl(): the shared /login page. */
  loginBaseUrl: string;
};

/**
 * Link to the shared login page that brings the user back here afterwards.
 * The /login page only honours `next` URLs under the session cookie's domain
 * (kss-it.com), which video.kss-it.com is. Modifier clicks and no-JS fall back to the bare
 * login URL.
 */
export function LoginLink({ loginBaseUrl }: LoginLinkProps) {
  function handleClick(event: MouseEvent<HTMLAnchorElement>) {
    if (
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    ) {
      return;
    }
    event.preventDefault();
    const next = encodeURIComponent(window.location.href);
    // Absolute either way: cross-origin in production, relative "/login"
    // locally. A full page load on purpose — login happens in another app.
    const target = new URL(
      `${loginBaseUrl}?next=${next}`,
      window.location.href,
    );
    window.location.assign(target.toString());
  }

  return (
    <a
      href={loginBaseUrl}
      onClick={handleClick}
      className="inline-block rounded bg-blue-600 px-4 py-2 font-semibold text-white hover:bg-blue-700"
    >
      ログイン
    </a>
  );
}
