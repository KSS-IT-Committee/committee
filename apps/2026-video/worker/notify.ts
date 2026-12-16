/**
 * Discord notifications for warnings and blocks (docs/design.md, "Warnings
 * and blocks"): the server's existing alert channel, through
 * DISCORD_WEBHOOK_URL. Notifications only: nothing is ever read back.
 *
 * - One message per user and rule per 10 minutes; a block (new or raised
 *   from a warning) is always sent at once. A new warning waits a minute
 *   first, so one that turns into a block straight away (a script) is one
 *   message, not two.
 * - At most 10 messages per 10 minutes in all; the rest are folded into one
 *   summary pointing at the admin page, so a burst can't flood the channel.
 * - No IP addresses or secrets; mentions are switched off and titles are
 *   escaped, so nothing in a title can ping anyone or format the message.
 *
 * `planNotifications` and `discordMessage` are pure and unit-tested; `post`
 * does the HTTP with a few retries. A failure never affects blocking.
 */

import { type AlertSeverity, isRuleId, RULE_TEXT } from "../lib/alert-rules.ts";

export const PER_RULE_MS = 10 * 60_000;
/** How long a new warning waits in case it becomes a block. */
export const WARNING_GRACE_MS = 60_000;
export const GLOBAL_WINDOW_MS = 10 * 60_000;
export const GLOBAL_MAX = 10;
/** Tries per alert before the worker gives up on sending it. */
export const MAX_ATTEMPTS = 5;

export type PendingAlert = {
  id: number;
  username: string;
  rule: string;
  severity: AlertSeverity;
  summary: string;
  videoTitle: string | null;
  firstSeen: number;
  lastSeen: number;
  /** Whether this alert itself was ever sent (a later send is an update). */
  notifiedBefore: boolean;
};

export type NotificationPlan = {
  /** Send these one by one. */
  send: PendingAlert[];
  /** Fold these into one summary message (and mark them done). */
  summarize: PendingAlert[];
  /** Leave pending for a later round. */
  wait: PendingAlert[];
};

/**
 * What to send now. `recent` is when messages went out (any alert) within
 * the global window; `lastByRule` when each "user\nrule" was last sent.
 */
export function planNotifications(
  pending: PendingAlert[],
  recent: number[],
  lastByRule: Map<string, number>,
  now: number,
): NotificationPlan {
  const plan: NotificationPlan = { send: [], summarize: [], wait: [] };
  let budget =
    GLOBAL_MAX - recent.filter((t) => now - t < GLOBAL_WINDOW_MS).length;
  // Blocks first, then oldest first.
  const ordered = [...pending].sort(
    (a, b) =>
      (a.severity === "block" ? 0 : 1) - (b.severity === "block" ? 0 : 1) ||
      a.lastSeen - b.lastSeen ||
      a.id - b.id,
  );
  const sentKeys = new Set<string>();
  for (const alert of ordered) {
    const key = `${alert.username}\n${alert.rule}`;
    const last = lastByRule.get(key);
    const tooSoon =
      sentKeys.has(key) ||
      (last !== undefined && now - last < PER_RULE_MS) ||
      (!alert.notifiedBefore && now - alert.firstSeen < WARNING_GRACE_MS);
    if (tooSoon && alert.severity !== "block") {
      plan.wait.push(alert);
      continue;
    }
    if (budget > 0) {
      plan.send.push(alert);
      sentKeys.add(key);
      budget -= 1;
    } else {
      plan.summarize.push(alert);
    }
  }
  // One summary message uses one slot of the next window too; with nothing
  // left, it still goes (it is the only message this round).
  return plan;
}

const JST = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
});

/** Text that Discord shows as typed: markdown and links neutralised. */
export function escapeDiscord(text: string, max = 120): string {
  const short = text.length > max ? `${text.slice(0, max - 1)}…` : text;
  return short
    .replace(/[\r\n]+/g, " ")
    .replace(/([\\*_~`|<>[\]])/g, "\\$1")
    .replace(/@/g, "@​")
    .replace(/:\/\//g, ":​//");
}

export type DiscordMessage = {
  content: string;
  allowed_mentions: { parse: [] };
  /** SUPPRESS_EMBEDS: no link previews. */
  flags: 4;
};

function wrap(content: string): DiscordMessage {
  return {
    content: content.slice(0, 1900),
    allowed_mentions: { parse: [] },
    flags: 4,
  };
}

/** The message for one alert. `origin` is the app's public origin, if known. */
export function discordMessage(
  alert: PendingAlert,
  origin: string | null,
): DiscordMessage {
  const rule = isRuleId(alert.rule) ? RULE_TEXT[alert.rule] : alert.rule;
  const head =
    alert.severity === "block"
      ? "【video】自動ブロック"
      : alert.notifiedBefore
        ? "【video】警告（続いています）"
        : "【video】警告";
  const lines = [
    `${head}: ${escapeDiscord(rule)}`,
    `ユーザー: ${escapeDiscord(alert.username, 32)}`,
    ...(alert.videoTitle ? [`動画: ${escapeDiscord(alert.videoTitle)}`] : []),
    `内容: ${escapeDiscord(alert.summary, 200)}`,
    `時刻: ${JST.format(new Date(alert.lastSeen))}`,
    ...(alert.severity === "block"
      ? [
          "このユーザーは全ての動画を見られなくなりました。解除は管理ページから。",
        ]
      : []),
    ...(origin ? [`${origin}/admin/warnings/${alert.id}`] : []),
  ];
  return wrap(lines.join("\n"));
}

/** One message for alerts over the global limit. */
export function summaryMessage(
  alerts: PendingAlert[],
  origin: string | null,
): DiscordMessage {
  const blocks = alerts.filter((a) => a.severity === "block").length;
  const users = new Set(alerts.map((a) => a.username)).size;
  const lines = [
    `【video】警告が多いため、まとめて通知します: ${alerts.length} 件（${users} 人、うち自動ブロック ${blocks} 件）`,
    ...(origin ? [`${origin}/admin/warnings`] : []),
  ];
  return wrap(lines.join("\n"));
}

/**
 * POST one message; true when Discord took it. Retries a little (and
 * honours Discord's retry_after on 429), with a short timeout each.
 */
export async function post(
  url: string,
  message: DiscordMessage,
  options: { tries?: number; timeoutMs?: number } = {},
): Promise<boolean> {
  const tries = options.tries ?? 3;
  for (let attempt = 1; attempt <= tries; attempt++) {
    try {
      const response = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(message),
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      });
      if (response.ok) return true;
      let waitMs = 1_000 * attempt;
      if (response.status === 429) {
        const body = (await response.json().catch(() => ({}))) as {
          retry_after?: number;
        };
        if (typeof body.retry_after === "number") {
          waitMs = Math.min(10_000, Math.ceil(body.retry_after * 1000));
        }
      } else if (response.status >= 400 && response.status < 500) {
        return false; // a bad URL or message won't get better
      }
      if (attempt < tries) await new Promise((r) => setTimeout(r, waitMs));
    } catch {
      if (attempt < tries) {
        await new Promise((r) => setTimeout(r, 1_000 * attempt));
      }
    }
  }
  return false;
}
