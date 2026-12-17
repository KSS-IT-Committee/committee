/**
 * Limits for leak checks (docs/design.md, "Invisible mark"). Pure, so the
 * page, the actions and the upload route share them.
 */

import { formatSize, GIB, type Parsed } from "@/lib/admin-input";

/** The largest leaked file accepted. Only its first 15 minutes are read. */
export const FORENSIC_MAX_BYTES = 4 * GIB;

/** Checks being sent, waiting or running at once, all uploaders together. */
export const FORENSIC_MAX_OPEN = 5;

export function parseForensicSize(value: unknown): Parsed<number> {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    return { ok: false, error: "ファイルが空です" };
  }
  if (value > FORENSIC_MAX_BYTES) {
    return {
      ok: false,
      error: `ファイルが大きすぎます（${formatSize(FORENSIC_MAX_BYTES)} まで）`,
    };
  }
  return { ok: true, value };
}
