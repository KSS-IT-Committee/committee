const DATE_TIME = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** A timestamp in Japan time, e.g. "2026/12/15 11:45". */
export function formatDateTime(date: Date): string {
  return DATE_TIME.format(date);
}

/** A video length, e.g. "0:15", "12:03" or "1:02:03". */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = String(total % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${s}` : `${m}:${s}`;
}

/** Converted sizes, e.g. "480p / 720p / 1080p". */
export function formatQualities(qualities: number[]): string {
  return qualities.map((q) => `${q}p`).join(" / ");
}
