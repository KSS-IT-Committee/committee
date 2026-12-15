/**
 * A short device description from a User-Agent header for the viewing
 * records, e.g. "Chrome / Windows" or "Firefox / Android". Only a hint:
 * the header is whatever the browser (or a tool) says.
 */
export function deviceLabel(userAgent: string | null | undefined): string {
  if (!userAgent) return "—";
  const ua = userAgent;
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /CrOS/.test(ua)
        ? "ChromeOS"
        : /Windows/.test(ua)
          ? "Windows"
          : /Mac OS X|Macintosh/.test(ua)
            ? "Mac"
            : /Linux/.test(ua)
              ? "Linux"
              : null;
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\//.test(ua)
      ? "Opera"
      : /Firefox\/|FxiOS/.test(ua)
        ? "Firefox"
        : /Chrome\/|CriOS/.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : /curl|wget|python|ffmpeg|yt-dlp/i.test(ua)
              ? (/^[\w-]+/.exec(ua)?.[0] ?? "tool")
              : null;
  if (!os && !browser) return ua.slice(0, 40);
  return [browser ?? "?", os ?? "?"].join(" / ");
}
