"use server";

import { and, eq, isNull, sql } from "drizzle-orm";
import { revalidatePath } from "next/cache";

import { alerts, viewerBlocks } from "@/db/schema";
import { getViewer } from "@/lib/access";
import type { ActionState } from "@/lib/action-state";
import { videoDb } from "@/lib/video-db";

/*
 * Uploaders lift blocks and acknowledge warnings (docs/design.md, "Warnings
 * and blocks"). Both record who, when and an optional note on the row, and
 * log a line. Server actions are reachable by a direct POST, so each checks
 * the caller itself.
 */

const NOT_ALLOWED: ActionState = {
  ok: false,
  message: "この操作にはアップローダーの権限が必要です",
};

/** Same key as USER_LOCK in lib/playback.ts and worker/alerts.ts. */
const USER_LOCK = 1;
const MAX_NOTE = 500;

function parseId(value: FormDataEntryValue | null): number | null {
  if (typeof value !== "string" || !/^\d{1,15}$/.test(value)) return null;
  return Number(value);
}

function parseNote(value: FormDataEntryValue | null): string | null {
  if (typeof value !== "string") return null;
  const note = value.trim().slice(0, MAX_NOTE);
  return note.length > 0 ? note : null;
}

function audit(message: string, extra: Record<string, unknown>): void {
  console.log(
    JSON.stringify({ at: new Date().toISOString(), message, ...extra }),
  );
}

/**
 * Lift a user's block: they can watch again from their next start. Their
 * open warnings are acknowledged with it, and what they did before now no
 * longer counts towards a new block (worker/alerts.ts), so they are not
 * blocked again at once for the same thing.
 */
export async function liftBlock(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await getViewer();
  if (!viewer?.isUploader) return NOT_ALLOWED;
  const id = parseId(formData.get("blockId"));
  if (id === null) return { ok: false, message: "ブロックが見つかりません" };
  const note = parseNote(formData.get("note"));

  const lifted = await videoDb.transaction(async (tx) => {
    const [block] = await tx
      .select({ username: viewerBlocks.username })
      .from(viewerBlocks)
      .where(eq(viewerBlocks.id, id));
    if (!block) return null;
    // The worker blocks under this lock: lift and block never interleave.
    await tx.execute(
      sql`select pg_advisory_xact_lock(${USER_LOCK}, hashtext(${block.username}))`,
    );
    const [row] = await tx
      .update(viewerBlocks)
      .set({ liftedAt: sql`now()`, liftedBy: viewer.username, liftNote: note })
      .where(and(eq(viewerBlocks.id, id), isNull(viewerBlocks.liftedAt)))
      .returning({ username: viewerBlocks.username });
    if (!row) return null;
    const acknowledged = await tx
      .update(alerts)
      .set({
        acknowledgedAt: sql`now()`,
        acknowledgedBy: viewer.username,
        ackNote: note ?? "ブロック解除",
        notifyPending: false,
      })
      .where(
        and(eq(alerts.username, row.username), isNull(alerts.acknowledgedAt)),
      )
      .returning({ id: alerts.id });
    return { username: row.username, alerts: acknowledged.map((a) => a.id) };
  });
  if (!lifted) {
    return { ok: false, message: "このブロックはすでに解除されています" };
  }
  audit("block lifted", {
    blockId: id,
    username: lifted.username,
    by: viewer.username,
    note,
    acknowledgedAlerts: lifted.alerts,
  });
  revalidatePath("/", "layout");
  return {
    ok: true,
    message: `${lifted.username} のブロックを解除しました`,
  };
}

/** Acknowledge a warning (one that did not block). */
export async function acknowledgeAlert(
  _prev: ActionState,
  formData: FormData,
): Promise<ActionState> {
  const viewer = await getViewer();
  if (!viewer?.isUploader) return NOT_ALLOWED;
  const id = parseId(formData.get("alertId"));
  if (id === null) return { ok: false, message: "警告が見つかりません" };
  const note = parseNote(formData.get("note"));

  const done = await videoDb.transaction(async (tx) => {
    const [alert] = await tx
      .select({ username: alerts.username })
      .from(alerts)
      .where(eq(alerts.id, id));
    if (!alert) return null;
    await tx.execute(
      sql`select pg_advisory_xact_lock(${USER_LOCK}, hashtext(${alert.username}))`,
    );
    // A block is closed by lifting it, not here.
    const [row] = await tx
      .update(alerts)
      .set({
        acknowledgedAt: sql`now()`,
        acknowledgedBy: viewer.username,
        ackNote: note,
        notifyPending: false,
      })
      .where(
        and(
          eq(alerts.id, id),
          isNull(alerts.acknowledgedAt),
          eq(alerts.severity, "warning"),
        ),
      )
      .returning({ username: alerts.username, rule: alerts.rule });
    return row ?? null;
  });
  if (!done) {
    return {
      ok: false,
      message:
        "この警告は確認済みか、ブロックです（ブロックは解除してください）",
    };
  }
  audit("alert acknowledged", {
    alertId: id,
    username: done.username,
    rule: done.rule,
    by: viewer.username,
    note,
  });
  revalidatePath("/", "layout");
  return { ok: true, message: "確認済みにしました" };
}
