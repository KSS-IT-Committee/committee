/**
 * Warnings and automatic blocks, the database side (docs/design.md,
 * "Warnings and blocks"). Every DETECT_MS the worker:
 *
 * 1. loads the last 30 minutes of the viewing log in one snapshot, leaving
 *    out each user's log from before their last lifted block or
 *    acknowledged warning (what an uploader has already dealt with doesn't
 *    count again) and users who are blocked already;
 * 2. runs the detectors (worker/detect.ts);
 * 3. records each finding: one open alert per user and rule, updated while
 *    it goes on; a block also goes into viewer_blocks and ends the user's
 *    open playbacks (`blocked`) in the same transaction, under the same
 *    per-user lock the app takes to open a playback, so no playback can
 *    start between the two.
 *
 * Sending to Discord (`sendNotifications`, worker/notify.ts) runs on its own
 * timer, so a slow webhook never holds detection up.
 *
 * Uploaders are never blocked automatically: what would block them is
 * recorded as a warning (they manage everything, and a block must never
 * lock the admins out). Checked under the per-user lock, which granting
 * uploader rights takes too.
 */

import type { Sql, TransactionSql } from "postgres";

import { WINDOW_MINUTES } from "../lib/alert-rules.ts";
import {
  detect,
  type Finding,
  type OpenWarning,
  type RefusalCount,
  type ServedFetch,
  type SessionInfo,
} from "./detect.ts";
import {
  discordMessage,
  GLOBAL_WINDOW_MS,
  grewSince,
  MAX_ATTEMPTS,
  type PendingAlert,
  planNotifications,
  post,
  summaryMessage,
} from "./notify.ts";

/** Same key as USER_LOCK in lib/playback.ts (openPlayback). */
const USER_LOCK = 1;

const RESETS = (sql: Sql) => sql`
  resets as (
    select username, max(t) as at from (
      select username, lifted_at as t from viewer_blocks
        where lifted_at is not null
      union all
      select username, acknowledged_at from alerts
        where acknowledged_at is not null
    ) x group by username),
  blocked as (
    select username from viewer_blocks where lifted_at is null)`;

/**
 * A user's reset mark: when an uploader last lifted a block of theirs or
 * acknowledged one of their warnings (µs, as text; null if never). Read
 * with the evidence and again under the lock before recording: a change
 * means the evidence was dealt with meanwhile.
 */
const RESET_MARK = (sql: Sql, username: string) => sql`
  (extract(epoch from greatest(
    (select max(lifted_at) from viewer_blocks where username = ${username}),
    (select max(acknowledged_at) from alerts where username = ${username})
  )) * 1000000)::bigint::text`;

type Row = Record<string, unknown>;
const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));

function toSession(row: Row): SessionInfo {
  return {
    id: String(row.id),
    username: String(row.username),
    videoId: (row.video_id as string | null) ?? null,
    videoTitle: (row.video_title as string | null) ?? null,
    code: String(row.code),
    createdAt: Number(row.created_ms),
    heartbeats: Number(row.heartbeats ?? 0),
    userAgent: (row.user_agent as string | null) ?? null,
  };
}

export type DetectionResult = {
  findings: number;
  newAlerts: number;
  blocked: string[];
};

type Snapshot = {
  now: number;
  served: ServedFetch[];
  refusals: RefusalCount[];
  started: SessionInfo[];
  sessions: SessionInfo[];
  openWarnings: OpenWarning[];
  /** Each user's reset mark as this snapshot saw it (absent: none). */
  resets: Map<string, string>;
};

/** One detection round: load, detect, record. */
export async function runDetection(sql: Sql): Promise<DetectionResult> {
  // Everything from one snapshot, so the reset marks match the evidence.
  const snapshot = (await sql.begin(
    "isolation level repeatable read read only",
    (tx: TransactionSql) => load(tx as unknown as Sql),
  )) as Snapshot;
  const { resets, ...input } = snapshot;
  const findings = detect(input);
  if (findings.length === 0) return { findings: 0, newAlerts: 0, blocked: [] };

  let newAlerts = 0;
  const blocked: string[] = [];
  for (const finding of findings) {
    const result = await record(
      sql,
      finding,
      resets.get(finding.username) ?? null,
    );
    if (result.created) newAlerts += 1;
    if (result.blocked) blocked.push(finding.username);
  }
  return { findings: findings.length, newAlerts, blocked };
}

async function load(sql: Sql): Promise<Snapshot> {
  const window = WINDOW_MINUTES;
  const [{ now_ms: nowMs }] = await sql<{ now_ms: string }[]>`
    select (extract(epoch from now()) * 1000)::bigint as now_ms`;
  const now = Number(nowMs);

  const served = (
    await sql<Row[]>`
      with ${RESETS(sql)}
      select pf.session_id, pf.username, pf.video_id, pf.piece_index,
        (extract(epoch from pf.created_at) * 1000)::bigint as at_ms,
        pf.piece_start_seconds, pf.reported_position_seconds,
        pf.beat_age_seconds, pf.beat_count
      from piece_fetches pf
      left join resets r on r.username = pf.username
      where pf.status = 200 and pf.piece_index is not null
        and pf.created_at > now() - make_interval(mins => ${window})
        and (r.at is null or pf.created_at > r.at)
        and pf.username not in (select username from blocked)`
  ).map((row): ServedFetch => ({
    sessionId: (row.session_id as string | null) ?? null,
    username: String(row.username),
    videoId: (row.video_id as string | null) ?? null,
    pieceIndex: Number(row.piece_index),
    at: Number(row.at_ms),
    pieceStart: num(row.piece_start_seconds),
    position: num(row.reported_position_seconds),
    beatAge: num(row.beat_age_seconds),
    beats: num(row.beat_count),
  }));

  const refusals = (
    await sql<Row[]>`
      with ${RESETS(sql)}
      select pf.username, pf.reason,
        count(*) filter (where pf.created_at > now() - interval '5 minutes')::int as in5,
        count(*) filter (where pf.created_at > now() - interval '10 minutes')::int as in10,
        count(*)::int as in30,
        -- The playbacks of each rule's window (detect.ts keeps the newest).
        ((array_agg(distinct pf.session_id::text) filter (where pf.session_id
          is not null and pf.created_at > now() - interval '5 minutes'))[1:200])::text[] as sessions5,
        ((array_agg(distinct pf.session_id::text) filter (where pf.session_id
          is not null and pf.created_at > now() - interval '10 minutes'))[1:200])::text[] as sessions10
      from piece_fetches pf
      left join resets r on r.username = pf.username
      where pf.status <> 200 and pf.reason is not null
        and pf.created_at > now() - make_interval(mins => ${window})
        and (r.at is null or pf.created_at > r.at)
        and pf.username not in (select username from blocked)
      group by pf.username, pf.reason`
  ).map((row): RefusalCount => ({
    username: String(row.username),
    reason: String(row.reason),
    in5Min: Number(row.in5),
    in10Min: Number(row.in10),
    in30Min: Number(row.in30),
    sessionIds: {
      in5Min: ((row.sessions5 as string[] | null) ?? []).map(String),
      in10Min: ((row.sessions10 as string[] | null) ?? []).map(String),
    },
  }));

  const started = (
    await sql<Row[]>`
      with ${RESETS(sql)}
      select ps.id, ps.username, ps.video_id, ps.code, ps.heartbeats,
        ps.user_agent, coalesce(v.title, ps.video_title) as video_title,
        (extract(epoch from ps.created_at) * 1000)::bigint as created_ms
      from playback_sessions ps
      left join videos v on v.id = ps.video_id
      left join resets r on r.username = ps.username
      where ps.created_at > now() - make_interval(mins => ${window})
        and (r.at is null or ps.created_at > r.at)
        and ps.username not in (select username from blocked)`
  ).map(toSession);

  const known = new Set(started.map((s) => s.id));
  const missing = [
    ...new Set(
      [
        ...served.map((f) => f.sessionId),
        ...refusals.flatMap((r) => r.sessionIds.in10Min),
      ].filter((id): id is string => id !== null && !known.has(id)),
    ),
  ];
  const sessions =
    missing.length === 0
      ? []
      : (
          await sql<Row[]>`
            select ps.id, ps.username, ps.video_id, ps.code, ps.heartbeats,
              ps.user_agent, coalesce(v.title, ps.video_title) as video_title,
              (extract(epoch from ps.created_at) * 1000)::bigint as created_ms
            from playback_sessions ps
            left join videos v on v.id = ps.video_id
            where ps.id in ${sql(missing)}`
        ).map(toSession);

  const openWarnings = (
    await sql<Row[]>`
      select username, rule,
        (extract(epoch from last_seen_at) * 1000)::bigint as last_ms
      from alerts
      where acknowledged_at is null and severity = 'warning'
        and last_seen_at > now() - make_interval(mins => ${window})`
  ).map(
    (row) =>
      ({
        username: String(row.username),
        rule: row.rule,
        lastSeen: Number(row.last_ms),
      }) as OpenWarning,
  );

  // The same value as RESET_MARK, for every user who has one.
  const resetRows = await sql<{ username: string; mark: string }[]>`
    select username, (extract(epoch from max(t)) * 1000000)::bigint::text as mark
    from (
      select username, lifted_at as t from viewer_blocks
        where lifted_at is not null
      union all
      select username, acknowledged_at from alerts
        where acknowledged_at is not null
    ) x group by username`;
  return {
    now,
    served,
    refusals,
    started,
    sessions,
    openWarnings,
    resets: new Map(resetRows.map((r) => [r.username, r.mark])),
  };
}

/**
 * Record one finding. Skipped when the user is blocked already, or an
 * uploader lifted a block or acknowledged a warning of theirs since the
 * evidence was read (`seenReset` no longer matches: it no longer counts).
 * Whether the user is an uploader is read here, under the lock that
 * granting uploader rights also takes.
 */
async function record(
  sql: Sql,
  finding: Finding,
  seenReset: string | null,
): Promise<{ created: boolean; blocked: boolean }> {
  return (await sql.begin(async (tx: TransactionSql) => {
    await tx`select pg_advisory_xact_lock(${USER_LOCK}, hashtext(${finding.username}))`;
    const [state] = await tx<
      { reset: string | null; blocked: boolean; uploader: boolean }[]
    >`
      select ${RESET_MARK(tx as unknown as Sql, finding.username)} as reset,
        exists (select 1 from viewer_blocks
          where username = ${finding.username} and lifted_at is null) as blocked,
        exists (select 1 from uploaders
          where username = ${finding.username}) as uploader`;
    if (state.blocked) return { created: false, blocked: false };
    if ((state.reset ?? null) !== seenReset) {
      return { created: false, blocked: false };
    }
    const exempt = state.uploader;
    const severity =
      finding.severity === "block" && exempt ? "warning" : finding.severity;
    const summary =
      finding.severity === "block" && exempt
        ? `${finding.summary}（アップローダーのためブロックしません）`
        : finding.summary;

    const [open] = await tx<
      {
        id: string;
        severity: string;
        notified_counts: Record<string, number> | null;
      }[]
    >`
      select id, severity, notified_counts
      from alerts
      where username = ${finding.username} and rule = ${finding.rule}
        and acknowledged_at is null
      for update`;
    let alertId: number;
    let created = false;
    if (open) {
      const raise = open.severity === "warning" && severity === "block";
      // Still going on: a reminder when the numbers grew since the last
      // message (notify.ts holds it to one per 10 min).
      const grew = grewSince(open.notified_counts, finding.evidence.counts);
      await tx`
        update alerts set
          last_seen_at = now(),
          summary = ${summary.slice(0, 300)},
          evidence = ${tx.json(finding.evidence)},
          video_id = coalesce(${finding.videoId}, video_id),
          video_title = coalesce(${finding.videoTitle?.slice(0, 200) ?? null}, video_title),
          severity = ${raise ? "block" : open.severity},
          notify_pending = notify_pending or ${raise || grew},
          notify_attempts = case when ${raise} then 0 else notify_attempts end
        where id = ${open.id}`;
      alertId = Number(open.id);
      if (!raise) return { created: false, blocked: false };
    } else {
      const [row] = await tx<{ id: string }[]>`
        insert into alerts (username, rule, severity, summary, evidence,
          video_id, video_title, notify_pending)
        values (${finding.username}, ${finding.rule}, ${severity},
          ${summary.slice(0, 300)}, ${tx.json(finding.evidence)},
          ${finding.videoId}, ${finding.videoTitle?.slice(0, 200) ?? null}, true)
        returning id`;
      alertId = Number(row.id);
      created = true;
      if (severity !== "block") return { created, blocked: false };
    }

    await tx`
      insert into viewer_blocks (username, alert_id, rule)
      values (${finding.username}, ${alertId}, ${finding.rule})
      on conflict do nothing`;
    // Their open playback ends now: its next request gets 409 `blocked`.
    await tx`
      update playback_sessions set ended_at = now(), end_reason = 'blocked'
      where username = ${finding.username} and ended_at is null`;
    return { created, blocked: true };
  })) as { created: boolean; blocked: boolean };
}

/* ─────────────────────────── Discord ─────────────────────────── */

export type NotifyResult = {
  sent: number;
  failed: number;
  summarized: number;
  skipped: number;
};

/**
 * Send what is due. Without a webhook (PR previews, local runs) the due
 * alerts are marked done without sending, so nothing piles up to be sent
 * once one is configured. Only the worker's one notification timer calls
 * this, never two at once.
 */
export async function sendNotifications(
  sql: Sql,
  webhook: string | null,
  origin: string | null,
): Promise<NotifyResult> {
  const result: NotifyResult = {
    sent: 0,
    failed: 0,
    summarized: 0,
    skipped: 0,
  };
  const pendingRows = await sql<Row[]>`
    select id, username, rule, severity, summary, video_title,
      evidence -> 'counts' as counts,
      (extract(epoch from first_seen_at) * 1000)::bigint as first_ms,
      (extract(epoch from last_seen_at) * 1000)::bigint as last_ms,
      (notified_at is not null) as notified_before
    from alerts
    where notify_pending and notify_attempts < ${MAX_ATTEMPTS}
    -- Blocks first, so none waits behind a pile of warnings.
    order by (severity = 'block') desc, id
    limit 200`;
  if (pendingRows.length === 0) return result;
  if (!webhook) {
    // One statement over the rows as they are now: one raised meanwhile is
    // either cleared here too (nothing is sent anyway) or stays pending.
    const cleared = await sql`
      update alerts set notify_pending = false,
        notified_counts = evidence -> 'counts'
      where notify_pending and notify_attempts < ${MAX_ATTEMPTS}`;
    result.skipped = cleared.count;
    return result;
  }
  const counts = new Map(
    pendingRows.map((row) => [
      Number(row.id),
      (row.counts ?? {}) as Record<string, number>,
    ]),
  );
  const pending: PendingAlert[] = pendingRows.map((row) => ({
    id: Number(row.id),
    username: String(row.username),
    rule: String(row.rule),
    severity: row.severity === "block" ? "block" : "warning",
    summary: String(row.summary),
    videoTitle: (row.video_title as string | null) ?? null,
    firstSeen: Number(row.first_ms),
    lastSeen: Number(row.last_ms),
    notifiedBefore: row.notified_before === true,
  }));
  const [{ now_ms }] = await sql<{ now_ms: string }[]>`
    select (extract(epoch from now()) * 1000)::bigint as now_ms`;
  const now = Number(now_ms);
  // The global limit counts messages posted (one per post), the per-rule
  // hold when each user and rule was last told.
  const posted = await sql<{ at_ms: string }[]>`
    select (extract(epoch from sent_at) * 1000)::bigint as at_ms
    from alert_notifications
    where sent_at > now() - make_interval(secs => ${GLOBAL_WINDOW_MS / 1000})`;
  const toldRows = await sql<Row[]>`
    select username, rule,
      (extract(epoch from max(notified_at)) * 1000)::bigint as at_ms
    from alerts
    where notified_at > now() - interval '10 minutes'
    group by username, rule`;
  const lastByRule = new Map(
    toldRows.map((row) => [`${row.username}\n${row.rule}`, Number(row.at_ms)]),
  );
  const plan = planNotifications(
    pending,
    posted.map((row) => Number(row.at_ms)),
    lastByRule,
    now,
  );

  // Detection runs meanwhile, and may raise an alert from warning to block
  // while its warning is being posted. Severity only ever goes that way, so
  // the severity selected is the revision that was sent: the bookkeeping
  // below applies to it only, and a block raised since stays pending (its
  // attempts were reset when it was raised). Grown numbers need no such
  // check: notified_counts keeps what was sent, so the next round sees
  // they grew again.
  const delivered = async (alerts: PendingAlert[]) => {
    await sql.begin(async (tx: TransactionSql) => {
      await tx`insert into alert_notifications (alerts) values (${alerts.length})`;
      for (const alert of alerts) {
        await tx`
          update alerts set notified_at = now(),
            notified_counts = ${tx.json(counts.get(alert.id) ?? {})},
            notify_pending = severity <> ${alert.severity},
            notify_attempts = case when severity = ${alert.severity}
              then 0 else notify_attempts end
          where id = ${alert.id}`;
      }
    });
  };
  const undelivered = async (alerts: PendingAlert[]) => {
    await sql.begin(async (tx: TransactionSql) => {
      for (const alert of alerts) {
        await tx`
          update alerts set notify_attempts = notify_attempts + 1,
            notify_pending = notify_attempts + 1 < ${MAX_ATTEMPTS}
          where id = ${alert.id} and severity = ${alert.severity}`;
      }
    });
  };
  for (const alert of plan.send) {
    if (await post(webhook, discordMessage(alert, origin))) {
      await delivered([alert]);
      result.sent += 1;
    } else {
      await undelivered([alert]);
      result.failed += 1;
    }
  }
  if (plan.summarize.length > 0) {
    if (await post(webhook, summaryMessage(plan.summarize, origin))) {
      await delivered(plan.summarize);
      result.summarized = plan.summarize.length;
    } else {
      await undelivered(plan.summarize);
      result.failed += plan.summarize.length;
    }
  }
  return result;
}

/** Closed alerts and lifted blocks go 30 days after closing (with the logs). */
export async function purgeAlerts(
  sql: Sql,
  days: number,
): Promise<{ alerts: number; blocks: number }> {
  const blocks = await sql`
    delete from viewer_blocks
    where lifted_at is not null
      and lifted_at < now() - make_interval(days => ${days})`;
  const alerts = await sql`
    delete from alerts
    where acknowledged_at is not null
      and acknowledged_at < now() - make_interval(days => ${days})`;
  // Only the 10-minute message limit reads these.
  await sql`delete from alert_notifications where sent_at < now() - interval '1 day'`;
  return { alerts: alerts.count, blocks: blocks.count };
}
