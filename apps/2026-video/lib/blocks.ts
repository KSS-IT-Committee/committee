import "server-only";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { alerts, playbackSessions, viewerBlocks } from "@/db/schema";
import { isRuleId, RULE_TEXT } from "@/lib/alert-rules";
import { videoDb, type VideoExecutor } from "@/lib/video-db";
import { isVideoId } from "@/lib/video-layout";

/**
 * Warnings and blocks, the app's side (docs/design.md, "Warnings and
 * blocks"). The worker finds them (worker/alerts.ts); here they are read for
 * the pages and the play routes, and lifted or acknowledged by uploaders
 * (app/admin/warnings/actions.ts).
 */

export type ActiveBlock = { id: number; rule: string; createdAt: Date };

/** The user's active block, if any. */
export async function activeBlock(
  username: string,
  db: VideoExecutor = videoDb,
): Promise<ActiveBlock | null> {
  const [row] = await db
    .select({
      id: viewerBlocks.id,
      rule: viewerBlocks.rule,
      createdAt: viewerBlocks.createdAt,
    })
    .from(viewerBlocks)
    .where(
      and(eq(viewerBlocks.username, username), isNull(viewerBlocks.liftedAt)),
    )
    .limit(1);
  return row ?? null;
}

/** Which of these users are blocked now. */
export async function blockedAmong(usernames: string[]): Promise<Set<string>> {
  const unique = [...new Set(usernames)];
  if (unique.length === 0) return new Set();
  const rows = await videoDb
    .select({ username: viewerBlocks.username })
    .from(viewerBlocks)
    .where(
      and(
        inArray(viewerBlocks.username, unique),
        isNull(viewerBlocks.liftedAt),
      ),
    );
  return new Set(rows.map((r) => r.username));
}

/** Open alerts (the 警告 badge), and how many of them are blocks. */
export async function openAlertCounts(): Promise<{
  open: number;
  blocks: number;
}> {
  const [row] = await videoDb
    .select({
      open: sql<number>`count(*)`.mapWith(Number),
      blocks:
        sql<number>`count(*) filter (where ${alerts.severity} = 'block')`.mapWith(
          Number,
        ),
    })
    .from(alerts)
    .where(isNull(alerts.acknowledgedAt));
  return { open: row?.open ?? 0, blocks: row?.blocks ?? 0 };
}

export type AlertEvidence = {
  counts: Record<string, number>;
  sessionIds: string[];
  codes: string[];
};

export type AlertRecord = {
  id: number;
  username: string;
  rule: string;
  ruleText: string;
  severity: "warning" | "block";
  summary: string;
  evidence: AlertEvidence;
  videoId: string | null;
  videoTitle: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
  acknowledgedAt: Date | null;
  acknowledgedBy: string | null;
  ackNote: string | null;
  notifiedAt: Date | null;
  /** The block this alert caused, if it did. */
  block: {
    id: number;
    createdAt: Date;
    liftedAt: Date | null;
    liftedBy: string | null;
    liftNote: string | null;
  } | null;
};

export const ALERTS_PER_PAGE = 50;

const alertColumns = {
  id: alerts.id,
  username: alerts.username,
  rule: alerts.rule,
  severity: alerts.severity,
  summary: alerts.summary,
  evidence: alerts.evidence,
  videoId: alerts.videoId,
  videoTitle: alerts.videoTitle,
  firstSeenAt: alerts.firstSeenAt,
  lastSeenAt: alerts.lastSeenAt,
  acknowledgedAt: alerts.acknowledgedAt,
  acknowledgedBy: alerts.acknowledgedBy,
  ackNote: alerts.ackNote,
  notifiedAt: alerts.notifiedAt,
  blockId: viewerBlocks.id,
  blockCreatedAt: viewerBlocks.createdAt,
  liftedAt: viewerBlocks.liftedAt,
  liftedBy: viewerBlocks.liftedBy,
  liftNote: viewerBlocks.liftNote,
};

type AlertRow = {
  [K in keyof typeof alertColumns]:
    (typeof alertColumns)[K]["_"]["data"] | null;
};

function toAlert(row: AlertRow): AlertRecord {
  const rule = row.rule!;
  return {
    id: row.id!,
    username: row.username!,
    rule,
    ruleText: isRuleId(rule) ? RULE_TEXT[rule] : rule,
    severity: row.severity === "block" ? "block" : "warning",
    summary: row.summary!,
    evidence: {
      counts: row.evidence?.counts ?? {},
      sessionIds: row.evidence?.sessionIds ?? [],
      codes: row.evidence?.codes ?? [],
    },
    videoId: row.videoId,
    videoTitle: row.videoTitle,
    firstSeenAt: row.firstSeenAt!,
    lastSeenAt: row.lastSeenAt!,
    acknowledgedAt: row.acknowledgedAt,
    acknowledgedBy: row.acknowledgedBy,
    ackNote: row.ackNote,
    notifiedAt: row.notifiedAt,
    block:
      row.blockId === null
        ? null
        : {
            id: row.blockId,
            createdAt: row.blockCreatedAt!,
            liftedAt: row.liftedAt,
            liftedBy: row.liftedBy,
            liftNote: row.liftNote,
          },
  };
}

/**
 * Alerts newest first: open ones (state "open"), handled ones ("closed") or
 * all; optionally one user's.
 */
export async function listAlerts(options: {
  state: "open" | "closed" | "all";
  username?: string | null;
  page?: number;
}): Promise<{ alerts: AlertRecord[]; more: boolean }> {
  const page = Math.max(1, options.page ?? 1);
  const where = and(
    options.state === "open"
      ? isNull(alerts.acknowledgedAt)
      : options.state === "closed"
        ? sql`${alerts.acknowledgedAt} is not null`
        : undefined,
    options.username ? eq(alerts.username, options.username) : undefined,
  );
  const rows = await videoDb
    .select(alertColumns)
    .from(alerts)
    .leftJoin(viewerBlocks, eq(viewerBlocks.alertId, alerts.id))
    .where(where)
    .orderBy(desc(alerts.lastSeenAt), desc(alerts.id))
    .limit(ALERTS_PER_PAGE + 1)
    .offset((page - 1) * ALERTS_PER_PAGE);
  return {
    alerts: rows.slice(0, ALERTS_PER_PAGE).map(toAlert),
    more: rows.length > ALERTS_PER_PAGE,
  };
}

export async function getAlert(id: number): Promise<AlertRecord | null> {
  const [row] = await videoDb
    .select(alertColumns)
    .from(alerts)
    .leftJoin(viewerBlocks, eq(viewerBlocks.alertId, alerts.id))
    .where(eq(alerts.id, id))
    .limit(1);
  return row ? toAlert(row) : null;
}

/** Active blocks, newest first (with the alert that caused each). */
export async function listActiveBlocks(): Promise<
  {
    id: number;
    username: string;
    rule: string;
    ruleText: string;
    createdAt: Date;
    alertId: number | null;
  }[]
> {
  const rows = await videoDb
    .select({
      id: viewerBlocks.id,
      username: viewerBlocks.username,
      rule: viewerBlocks.rule,
      createdAt: viewerBlocks.createdAt,
      alertId: viewerBlocks.alertId,
    })
    .from(viewerBlocks)
    .where(isNull(viewerBlocks.liftedAt))
    .orderBy(desc(viewerBlocks.createdAt));
  return rows.map((r) => ({
    ...r,
    ruleText: isRuleId(r.rule) ? RULE_TEXT[r.rule] : r.rule,
  }));
}

/** The codes of these playbacks still on record, by id (for the evidence). */
export async function playbackCodes(
  alertList: AlertRecord[],
): Promise<Map<string, string>> {
  const ids = [
    ...new Set(alertList.flatMap((a) => a.evidence.sessionIds)),
  ].filter(isVideoId);
  if (ids.length === 0) return new Map();
  const rows = await videoDb
    .select({ id: playbackSessions.id, code: playbackSessions.code })
    .from(playbackSessions)
    .where(inArray(playbackSessions.id, ids));
  return new Map(rows.map((r) => [r.id, r.code]));
}
