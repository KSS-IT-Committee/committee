/**
 * Warnings and automatic blocks (step 6, docs/design.md "Warnings and
 * blocks"): the rules, their thresholds and their names. Shared by the
 * worker, which runs the detectors (worker/detect.ts), and the app, which
 * shows the results — so Node built-ins only, no `@/` alias or
 * `server-only`.
 *
 * Every threshold is set against what the real player can do at worst
 * (components/player/), so a viewer using it normally, even skimming hard,
 * never reaches a block: a wrong block at the festival costs more than a
 * late one. Each rule warns well before it blocks.
 */

export type AlertSeverity = "warning" | "block";

export const RULE_IDS = [
  "fast-run",
  "no-heartbeat",
  "sparse-heartbeat",
  "rate",
  "parallel",
  "ticket-forged",
  "ticket-expired",
  "forbidden",
  "probing",
  "starts",
  "devices",
  "combined",
] as const;

export type RuleId = (typeof RULE_IDS)[number];

export function isRuleId(value: string): value is RuleId {
  return (RULE_IDS as readonly string[]).includes(value);
}

/** Japanese names for the admin pages and Discord. */
export const RULE_TEXT: Record<RuleId, string> = {
  "fast-run": "再生より速い連続取得",
  "no-heartbeat": "再生画面からの応答がない取得",
  "sparse-heartbeat": "再生画面からの応答が少ない取得",
  rate: "取得回数の上限超過の繰り返し",
  parallel: "同時取得の上限超過",
  "ticket-forged": "改ざんされた取得許可",
  "ticket-expired": "期限切れの取得許可の繰り返し",
  forbidden: "再生画面以外からの取得",
  probing: "存在しない部分の取得の繰り返し",
  starts: "再生開始の繰り返し",
  devices: "多数の端末からの再生",
  combined: "複数の警告の重なり",
};

/** Shown to a blocked viewer: the player, the home and watch pages. */
export const BLOCKED_TEXT =
  "不審な再生が検出されたため、現在すべての動画を再生できません。映像配信委員会に連絡してください。";

/** One piece is ~4 s of video (the worker cuts there). */
export const PIECE_SECONDS = 4;

/** How far back the detectors look. */
export const WINDOW_MINUTES = 30;

/**
 * The thresholds. Counts are per user unless said otherwise; a `block` of
 * null means the rule only ever warns.
 */
export const THRESHOLDS = {
  /**
   * Pieces of one video fetched in order, faster than anyone can watch.
   * The player keeps 30 s ahead and plays at most 2× (the browser's speed
   * menu), so an in-order run of M seconds fetched over W seconds of wall
   * time has M ≤ 2W + 30. Flagged when M ≥ 2.5 W + 60 (the rate limit
   * allows ~3×). Warn from 4 min of video; block from 10 min, and only
   * when most of the run was fetched with no player behind it (see
   * `playerless`). Seeking forward in steps can look fast, but a real
   * player reports where it is, so it never reaches the block.
   */
  fastRun: {
    ratio: 2.5,
    slackSeconds: 60,
    warnSeconds: 240,
    blockSeconds: 600,
    blockPlayerlessShare: 0.5,
  },
  /**
   * Pieces served to one playback that has never sent a heartbeat, once it
   * is old enough that the player would have sent several (one every 15 s,
   * paused or not; the first 15 s after the start). Checked against the
   * heartbeats so far, so a player seeking a lot in its first seconds is
   * not caught before its first heartbeat. 30 pieces is 2 min of video;
   * without heartbeats the ticket runs out after 90 s anyway.
   */
  noHeartbeat: {
    warnPieces: 15,
    warnAfterSeconds: 45,
    blockPieces: 30,
    blockAfterSeconds: 60,
  },
  /**
   * Heartbeats far rarer than the player's one per 15 s over a playback
   * fetching for 5 min or more. A muted video in a hidden tab can slow
   * the player's timers to one a minute, so this only warns, below that.
   */
  sparseHeartbeat: { minSpanSeconds: 300, secondsPerBeat: 120 },
  /**
   * Requests refused by the per-playback limit (45 pieces a minute). The
   * player asks one piece at a time and waits at least 1 s after each
   * refusal, so it can't pass 60 a minute (300 in 5 min) even when kept at
   * the limit, which only nonstop seeking does. Warn at half of that
   * ceiling; block only above it.
   */
  rate: { warnIn5Min: 150, blockIn5Min: 400 },
  /** More than 2 requests at once: the player asks one at a time. */
  parallel: { warnIn10Min: 3, blockIn10Min: 20 },
  /** Tickets with a bad signature or shape: the player only sends ours. */
  ticketForged: { warnIn10Min: 1, blockIn10Min: 5 },
  /**
   * Expired tickets: a laptop waking from sleep sends one, then renews.
   * Many mean pieces fetched without the heartbeat. Warning only.
   */
  ticketExpired: { warnIn10Min: 20 },
  /**
   * No `Sec-Fetch-Site` header at all: not a browser (the player can't
   * start without it). Warning only, and not counted by `combined`: an old
   * browser sent here by another site would look the same, so it must
   * never add up to a block. Requests another site sends a browser here
   * with (`cross-site`) count for nothing.
   */
  forbidden: { warnIn10Min: 1 },
  /**
   * Malformed requests (400) and pieces that don't exist for the user
   * (404): the player stops at the first 404 and never sends a 400.
   */
  probing: { warnIn10Min: 5, blockIn10Min: 30 },
  /**
   * Playbacks started. Each start resets the per-playback rate limit, so a
   * tool that restarts to dodge it shows up here; a person clicking
   * through videos and reloading starts a few a minute at most.
   */
  starts: { warnIn10Min: 20, blockIn10Min: 60 },
  /**
   * Different browsers/devices (User-Agent) starting playbacks within
   * 30 min: phone + laptop + tablet is three; five is an account shared.
   */
  devices: { warn: 3, block: 5 },
  /**
   * Open warnings of this many different rules within 30 min → block
   * (rules another site could trigger, `forbidden`, don't count).
   */
  combined: { rules: 3 },
} as const;

/**
 * A fetch with no player behind it: no heartbeat for 45 s (the player beats
 * every 15 s); none yet, on a playback then older than 45 s or one that has
 * still not beaten 45 s in (`neverBeat`: a script restarting to stay
 * young); or a piece far ahead of where the player last said it was (30 s
 * buffer, 2× speed and seeking since that heartbeat allowed for).
 */
export function playerless(fetch: {
  pieceStart: number | null;
  position: number | null;
  beatAge: number | null;
  sessionAgeSeconds: number | null;
  neverBeat?: boolean;
}): boolean {
  if (fetch.beatAge === null) {
    return fetch.neverBeat === true || (fetch.sessionAgeSeconds ?? 0) > 45;
  }
  if (fetch.beatAge > 45) return true;
  if (fetch.pieceStart === null || fetch.position === null) return false;
  return fetch.pieceStart - fetch.position > 120 + 2 * fetch.beatAge;
}
