import type { VideoRow } from "@/lib/admin-data";

/** How each video status reads on the admin pages. */
export const VIDEO_STATUS_TEXT: Record<VideoRow["status"], string> = {
  uploading: "アップロード中",
  queued: "変換待ち",
  converting: "変換中",
  ready: "変換済み",
  failed: "変換失敗",
};
