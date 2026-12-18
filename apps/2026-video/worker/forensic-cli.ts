/**
 * Check a leaked copy for the invisible mark from the command line, in the
 * worker container (docs/design.md, "Invisible mark"):
 *
 *   docker cp leak.mp4 video-worker:/tmp/leak.mp4
 *   docker exec video-worker node worker/forensic-cli.ts /tmp/leak.mp4 \
 *     [--video <id>] [--json]
 *   docker exec video-worker rm /tmp/leak.mp4
 *
 * Without --video every ready video is tried. Uses the worker's own env
 * (VIDEO_DATABASE_URL, VIDEO_STORAGE_DIR, VIDEO_MASTER_KEY) and only reads
 * the database. The same check runs from /admin/forensic.
 */

import path from "node:path";

import postgres from "postgres";

import {
  chanceText,
  clock,
  type ForensicResult,
  placementText,
  rangeText,
  VERDICT_TEXT,
} from "../lib/forensic-result.ts";
import { parseMasterKey } from "../lib/video-crypto.ts";
import { analyzeLeak } from "./forensic-jobs.ts";

function usage(): never {
  console.error(
    "usage: node worker/forensic-cli.ts <leaked file> [--video <id>] [--json]",
  );
  process.exit(2);
}

function report(r: ForensicResult): string {
  const lines: string[] = [];
  lines.push(`判定: ${VERDICT_TEXT[r.verdict]}`);
  if (r.video) {
    lines.push(
      `動画: ${r.video.title} (${r.video.id}) ` +
        (rangeText(r.video.from, r.video.to)
          ? `${rangeText(r.video.from, r.video.to)} ← ファイルの ${rangeText(r.video.leakFrom, r.video.leakTo)}`
          : "（部分は測れず）") +
        ` (時間合わせ z=${r.video.alignment.z.toFixed(0)})`,
    );
    const placed = placementText(r.video.placement);
    if (placed) lines.push(`  ${placed}`);
    for (const l of r.video.lookalikes ?? []) {
      lines.push(
        `  同じ映像: ${l.title} (${l.id}) ${clock(l.from)}–${clock(l.to)}`,
      );
    }
    for (const c of r.video.clips) {
      lines.push(
        `  含む切り出し: ${c.title} (${c.id}) ${clock(c.start)}–${clock(c.end)}`,
      );
    }
  } else {
    lines.push(`動画: 特定できません（${r.videosTried} 本と照合）`);
  }
  if (r.geometry) {
    lines.push(
      `画面: 横 ${(r.geometry.scaleX * 100).toFixed(0)}% 縦 ${(r.geometry.scaleY * 100).toFixed(0)}%${r.geometry.tilted ? "（斜め：撮影の可能性）" : ""}`,
    );
  }
  lines.push(
    `測定: ${r.pieces} 区間 / ${r.frames} フレーム、候補 ${r.candidates}`,
  );
  for (const v of r.viewers) {
    lines.push(
      `  視聴者 ${v.username}: z=${v.z.toFixed(1)} 偶然の一致 ${chanceText(v.falseMatch)}` +
        ` 一致率 ${(v.agreement * 100).toFixed(0)}%` +
        (v.footageSeconds !== null
          ? ` 必要な長さ ${v.footageSeconds.toFixed(0)} 秒`
          : "") +
        (v.codes.length ? ` コード ${v.codes.join(",")}` : ""),
    );
  }
  for (const p of r.playbacks.slice(0, 5)) {
    lines.push(
      `  視聴 ${p.id} ${p.username} ${p.code} ${p.createdAt}: z=${p.z.toFixed(1)} 偶然の一致 ${chanceText(p.falseMatch)}`,
    );
  }
  lines.push(
    `直接読み取り: ${r.blind.code ?? "読めません"}（${r.blind.bitsSeen}/96 ビット分）` +
      (r.blind.playback
        ? ` → ${r.blind.playback.username} ${r.blind.playback.createdAt}`
        : ""),
  );
  for (const note of r.notes) lines.push(`注: ${note}`);
  return lines.join("\n");
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let file: string | null = null;
  let videoId: string | null = null;
  let json = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--video") videoId = args[++i] ?? usage();
    else if (args[i] === "--json") json = true;
    else if (args[i].startsWith("-")) usage();
    else if (file === null) file = args[i];
    else usage();
  }
  if (!file) usage();
  const url = process.env.VIDEO_DATABASE_URL;
  const storage = process.env.VIDEO_STORAGE_DIR;
  if (!url || !storage) {
    console.error("VIDEO_DATABASE_URL and VIDEO_STORAGE_DIR must be set");
    process.exit(1);
  }
  const master = parseMasterKey(process.env.VIDEO_MASTER_KEY);
  const sql = postgres(url, { max: 1 });
  const controller = new AbortController();
  process.on("SIGINT", () => controller.abort());
  process.on("SIGTERM", () => controller.abort());
  try {
    const result = await analyzeLeak({
      sql,
      storage: path.resolve(storage),
      master,
      file: path.resolve(file),
      videoId,
      progress: (stage) => {
        if (!json) console.error(`… ${stage}`);
      },
      signal: controller.signal,
    });
    console.log(json ? JSON.stringify(result, null, 2) : report(result));
  } finally {
    await sql.end({ timeout: 5 });
  }
}

main().catch((error) => {
  console.error((error as Error).message);
  process.exit(1);
});
