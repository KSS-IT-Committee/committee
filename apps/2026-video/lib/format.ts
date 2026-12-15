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
