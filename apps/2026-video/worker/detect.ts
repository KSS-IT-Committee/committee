/**
 * The detectors behind warnings and automatic blocks (docs/design.md,
 * "Warnings and blocks"). Pure: the worker loads the last 30 minutes of the
 * viewing log (worker/alerts.ts) and this decides what is suspicious, by
 * the rules and thresholds in lib/alert-rules.ts. Unit-tested
 * (worker/detect.test.ts).
 */

import {
  type AlertSeverity,
  PIECE_SECONDS,
  playerless,
  RULE_TEXT,
  type RuleId,
  THRESHOLDS,
} from "../lib/alert-rules.ts";

/** A piece served (status 200), from `piece_fetches`. */
export type ServedFetch = {
  sessionId: string | null;
  username: string;
  videoId: string | null;
  pieceIndex: number;
  /** When it was requested, ms since the epoch. */
  at: number;
  /** The piece's start on the viewer's timeline, seconds. */
  pieceStart: number | null;
  /** Where the player last said it was, and how long ago (seconds). */
  position: number | null;
  beatAge: number | null;
  /** The playback's heartbeat count at this request (null on old rows). */
  beats: number | null;
};

/** Refused requests of one user for one reason, counted by window. */
export type RefusalCount = {
  username: string;
  reason: string;
  in5Min: number;
  in10Min: number;
  in30Min: number;
  /** Playbacks refused within the last 5 and 10 minutes. */
  sessionIds: { in5Min: string[]; in10Min: string[] };
};

/** A playback started in the window, or one the window's fetches name. */
export type SessionInfo = {
  id: string;
  username: string;
  videoId: string | null;
  videoTitle: string | null;
  code: string;
  createdAt: number;
  heartbeats: number;
  userAgent: string | null;
};

/** An open warning, for the `combined` rule. */
export type OpenWarning = { username: string; rule: RuleId; lastSeen: number };

export type DetectInput = {
  now: number;
  served: ServedFetch[];
  refusals: RefusalCount[];
  /** Playbacks started in the window (what `starts`/`devices` count). */
  started: SessionInfo[];
  /** Older playbacks the window's fetches belong to (lookup only). */
  sessions: SessionInfo[];
  openWarnings: OpenWarning[];
};

export type Evidence = {
  /** Numbers behind the finding, by name (shown on the admin page). */
  counts: Record<string, number>;
  /** Playbacks involved (newest first, at most 20) and their codes. */
  sessionIds: string[];
  codes: string[];
};

export type Finding = {
  username: string;
  rule: RuleId;
  severity: AlertSeverity;
  /** One Japanese line for the admin page and Discord. */
  summary: string;
  videoId: string | null;
  videoTitle: string | null;
  evidence: Evidence;
};

const MINUTE = 60_000;
const MAX_SESSIONS = 20;

function evidence(
  counts: Record<string, number>,
  sessionIds: Iterable<string>,
  sessions: Map<string, SessionInfo>,
): Evidence {
  const ids = [...new Set(sessionIds)]
    .map((id) => sessions.get(id))
    .filter((s): s is SessionInfo => s !== undefined)
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, MAX_SESSIONS);
  return {
    counts,
    sessionIds: ids.map((s) => s.id),
    codes: [...new Set(ids.map((s) => s.code))],
  };
}

const round = (n: number) => Math.round(n);

/** A finding's severity from warn/block thresholds (block may be absent). */
function level(
  value: number,
  warn: number,
  block: number | null,
): AlertSeverity | null {
  if (block !== null && value >= block) return "block";
  if (value >= warn) return "warning";
  return null;
}

/* ─────────────────────────── fast-run ─────────────────────────── */

export type Run = {
  /** Video seconds covered, wall seconds taken, pieces, playerless share. */
  mediaSeconds: number;
  wallSeconds: number;
  pieces: number;
  playerlessShare: number;
  sessionIds: string[];
};

/**
 * The in-order runs in one user's fetches of one video: consecutive piece
 * numbers, each first fetched no earlier than the one before. A refetch
 * (a size change, a seek back) is not new ground and is ignored.
 */
export function inOrderRuns(
  fetches: ServedFetch[],
  sessionCreated: Map<string, number>,
  /** Playbacks older than 45 s that have never sent a heartbeat. */
  neverBeat: Set<string> = new Set(),
): Run[] {
  const first = new Map<number, ServedFetch>();
  for (const f of [...fetches].sort((a, b) => a.at - b.at)) {
    if (!first.has(f.pieceIndex)) first.set(f.pieceIndex, f);
  }
  const indices = [...first.keys()].sort((a, b) => a - b);
  const runs: Run[] = [];
  let run: ServedFetch[] = [];
  const close = () => {
    if (run.length >= 2) {
      const a = run[0];
      const b = run[run.length - 1];
      const mediaSeconds =
        a.pieceStart !== null && b.pieceStart !== null
          ? b.pieceStart - a.pieceStart + PIECE_SECONDS
          : run.length * PIECE_SECONDS;
      const flagged = run.filter((f) =>
        playerless({
          pieceStart: f.pieceStart,
          position: f.position,
          beatAge: f.beatAge,
          sessionAgeSeconds:
            f.sessionId !== null && sessionCreated.has(f.sessionId)
              ? (f.at - sessionCreated.get(f.sessionId)!) / 1000
              : null,
          neverBeat: f.sessionId !== null && neverBeat.has(f.sessionId),
        }),
      ).length;
      runs.push({
        mediaSeconds,
        wallSeconds: (b.at - a.at) / 1000,
        pieces: run.length,
        playerlessShare: flagged / run.length,
        sessionIds: [
          ...new Set(
            run.map((f) => f.sessionId).filter((s): s is string => s !== null),
          ),
        ],
      });
    }
    run = [];
  };
  for (const index of indices) {
    const f = first.get(index)!;
    const prev = run[run.length - 1];
    if (prev && prev.pieceIndex === index - 1 && f.at >= prev.at) {
      run.push(f);
    } else {
      close();
      run.push(f);
    }
  }
  close();
  return runs;
}

/** Whether a run is faster than anyone can watch (see THRESHOLDS.fastRun). */
export function tooFast(run: Pick<Run, "mediaSeconds" | "wallSeconds">) {
  const t = THRESHOLDS.fastRun;
  return run.mediaSeconds >= t.ratio * run.wallSeconds + t.slackSeconds;
}

function fastRuns(
  input: DetectInput,
  sessions: Map<string, SessionInfo>,
): Finding[] {
  const t = THRESHOLDS.fastRun;
  const created = new Map([...sessions].map(([id, s]) => [id, s.createdAt]));
  const neverBeat = new Set(
    [...sessions.values()]
      .filter((s) => s.heartbeats === 0 && input.now - s.createdAt > 45_000)
      .map((s) => s.id),
  );
  const groups = new Map<string, ServedFetch[]>();
  for (const f of input.served) {
    if (f.videoId === null) continue;
    const key = `${f.username}\n${f.videoId}`;
    let list = groups.get(key);
    if (!list) groups.set(key, (list = []));
    list.push(f);
  }
  const out: Finding[] = [];
  for (const [key, fetches] of groups) {
    const [username, videoId] = key.split("\n");
    let worst: { run: Run; severity: AlertSeverity } | null = null;
    for (const run of inOrderRuns(fetches, created, neverBeat)) {
      if (!tooFast(run) || run.mediaSeconds < t.warnSeconds) continue;
      const severity: AlertSeverity =
        run.mediaSeconds >= t.blockSeconds &&
        run.playerlessShare >= t.blockPlayerlessShare
          ? "block"
          : "warning";
      if (
        !worst ||
        (severity === "block" && worst.severity === "warning") ||
        (severity === worst.severity &&
          run.mediaSeconds > worst.run.mediaSeconds)
      ) {
        worst = { run, severity };
      }
    }
    if (!worst) continue;
    const { run, severity } = worst;
    const title = titleOf(run.sessionIds, sessions);
    out.push({
      username,
      rule: "fast-run",
      severity,
      summary: `${round(run.mediaSeconds)} 秒分を ${round(run.wallSeconds)} 秒で順番に取得（再生画面の応答なし ${round(run.playerlessShare * 100)}%）`,
      videoId,
      videoTitle: title,
      evidence: evidence(
        {
          mediaSeconds: round(run.mediaSeconds),
          wallSeconds: round(run.wallSeconds),
          pieces: run.pieces,
          playerlessPercent: round(run.playerlessShare * 100),
        },
        run.sessionIds,
        sessions,
      ),
    });
  }
  return out;
}

function titleOf(
  sessionIds: string[],
  sessions: Map<string, SessionInfo>,
): string | null {
  return videoOf(sessionIds, sessions).videoTitle;
}

/** The video of the first of these playbacks that names one. */
function videoOf(
  sessionIds: string[],
  sessions: Map<string, SessionInfo>,
): { videoId: string | null; videoTitle: string | null } {
  for (const id of sessionIds) {
    const s = sessions.get(id);
    if (s?.videoTitle) return { videoId: s.videoId, videoTitle: s.videoTitle };
  }
  return { videoId: null, videoTitle: null };
}

/* ──────────────────────── heartbeat rules ──────────────────────── */

function heartbeatRules(
  input: DetectInput,
  sessions: Map<string, SessionInfo>,
): Finding[] {
  const bySession = new Map<string, ServedFetch[]>();
  for (const f of input.served) {
    if (f.sessionId === null) continue;
    let list = bySession.get(f.sessionId);
    if (!list) bySession.set(f.sessionId, (list = []));
    list.push(f);
  }
  const worst = new Map<string, Finding>();
  const keep = (finding: Finding) => {
    const key = `${finding.username}\n${finding.rule}`;
    const had = worst.get(key);
    if (
      !had ||
      (finding.severity === "block" && had.severity === "warning") ||
      (finding.severity === had.severity &&
        (finding.evidence.counts.pieces ?? 0) >
          (had.evidence.counts.pieces ?? 0))
    ) {
      worst.set(key, finding);
    }
  };
  const nb = THRESHOLDS.noHeartbeat;
  const sb = THRESHOLDS.sparseHeartbeat;
  for (const [id, fetches] of bySession) {
    const session = sessions.get(id);
    if (!session) continue;
    const pieces = new Set(fetches.map((f) => f.pieceIndex)).size;
    const ageSeconds = (input.now - session.createdAt) / 1000;
    if (session.heartbeats === 0) {
      const severity =
        pieces >= nb.blockPieces && ageSeconds >= nb.blockAfterSeconds
          ? "block"
          : pieces >= nb.warnPieces && ageSeconds >= nb.warnAfterSeconds
            ? "warning"
            : null;
      if (severity) {
        keep({
          username: session.username,
          rule: "no-heartbeat",
          severity,
          summary: `応答のない再生で ${pieces} 個（約 ${pieces * PIECE_SECONDS} 秒分）を取得`,
          videoId: session.videoId,
          videoTitle: session.videoTitle,
          evidence: evidence({ pieces }, [id], sessions),
        });
      }
      continue;
    }
    const ordered = [...fetches].sort((a, b) => a.at - b.at);
    // Heartbeats during the fetching (the counter's growth over it), not
    // since the playback began, over the span of the rows that carry the
    // counter. Rows logged before it existed (beats null) fall back to the
    // playback's count over the span of all rows.
    const counted = ordered.filter((f) => f.beats !== null);
    const sample = counted.length > 0 ? counted : ordered;
    const spanSeconds = (sample[sample.length - 1].at - sample[0].at) / 1000;
    const beats =
      counted.length > 0
        ? counted[counted.length - 1].beats! - counted[0].beats!
        : session.heartbeats;
    if (
      spanSeconds >= sb.minSpanSeconds &&
      beats < spanSeconds / sb.secondsPerBeat
    ) {
      keep({
        username: session.username,
        rule: "sparse-heartbeat",
        severity: "warning",
        summary: `${round(spanSeconds / 60)} 分間の取得で応答が ${beats} 回だけ`,
        videoId: session.videoId,
        videoTitle: session.videoTitle,
        evidence: evidence(
          {
            pieces,
            spanSeconds: round(spanSeconds),
            heartbeats: beats,
          },
          [id],
          sessions,
        ),
      });
    }
  }
  return [...worst.values()];
}

/* ────────────────────────── refusal rules ────────────────────────── */

/** Which rule a refusal reason counts towards, with its window. */
const REFUSAL_RULES: {
  rule: RuleId;
  reasons: string[];
  window: "in5Min" | "in10Min";
  warn: number;
  block: number | null;
  text: (n: number, minutes: number) => string;
}[] = [
  {
    rule: "rate",
    reasons: ["rate"],
    window: "in5Min",
    warn: THRESHOLDS.rate.warnIn5Min,
    block: THRESHOLDS.rate.blockIn5Min,
    text: (n, m) => `${m} 分間に取得回数の上限で ${n} 回拒否`,
  },
  {
    rule: "parallel",
    reasons: ["parallel"],
    window: "in10Min",
    warn: THRESHOLDS.parallel.warnIn10Min,
    block: THRESHOLDS.parallel.blockIn10Min,
    text: (n, m) => `${m} 分間に同時取得の上限で ${n} 回拒否`,
  },
  {
    rule: "ticket-forged",
    reasons: ["ticket-forged"],
    window: "in10Min",
    warn: THRESHOLDS.ticketForged.warnIn10Min,
    block: THRESHOLDS.ticketForged.blockIn10Min,
    text: (n, m) => `${m} 分間に不正な取得許可を ${n} 回送信`,
  },
  {
    rule: "ticket-expired",
    reasons: ["ticket-expired"],
    window: "in10Min",
    warn: THRESHOLDS.ticketExpired.warnIn10Min,
    block: null,
    text: (n, m) => `${m} 分間に期限切れの取得許可を ${n} 回送信`,
  },
  {
    rule: "forbidden",
    reasons: ["forbidden"],
    window: "in10Min",
    warn: THRESHOLDS.forbidden.warnIn10Min,
    block: null,
    text: (n, m) => `${m} 分間に再生画面以外から ${n} 回取得を試行`,
  },
  {
    rule: "probing",
    reasons: ["bad-request", "not-found"],
    window: "in10Min",
    warn: THRESHOLDS.probing.warnIn10Min,
    block: THRESHOLDS.probing.blockIn10Min,
    text: (n, m) => `${m} 分間に存在しない部分などを ${n} 回要求`,
  },
];

function refusalRules(
  input: DetectInput,
  sessions: Map<string, SessionInfo>,
): Finding[] {
  const out: Finding[] = [];
  const byUser = new Map<string, RefusalCount[]>();
  for (const r of input.refusals) {
    let list = byUser.get(r.username);
    if (!list) byUser.set(r.username, (list = []));
    list.push(r);
  }
  for (const [username, counts] of byUser) {
    for (const rule of REFUSAL_RULES) {
      const matching = counts.filter((c) => rule.reasons.includes(c.reason));
      const n = matching.reduce((sum, c) => sum + c[rule.window], 0);
      const severity = level(n, rule.warn, rule.block);
      if (!severity) continue;
      const ids = matching.flatMap((c) => c.sessionIds[rule.window]);
      out.push({
        username,
        rule: rule.rule,
        severity,
        summary: rule.text(n, rule.window === "in5Min" ? 5 : 10),
        ...videoOf(ids, sessions),
        evidence: evidence({ refused: n }, ids, sessions),
      });
    }
  }
  return out;
}

/* ─────────────────────── starts and devices ─────────────────────── */

function sessionRules(
  input: DetectInput,
  sessions: Map<string, SessionInfo>,
): Finding[] {
  const out: Finding[] = [];
  const byUser = new Map<string, SessionInfo[]>();
  for (const s of input.started) {
    if (input.now - s.createdAt > 30 * MINUTE) continue;
    let list = byUser.get(s.username);
    if (!list) byUser.set(s.username, (list = []));
    list.push(s);
  }
  for (const [username, list] of byUser) {
    const recent = list.filter((s) => input.now - s.createdAt <= 10 * MINUTE);
    const st = THRESHOLDS.starts;
    const startLevel = level(recent.length, st.warnIn10Min, st.blockIn10Min);
    if (startLevel) {
      out.push({
        username,
        rule: "starts",
        severity: startLevel,
        summary: `10 分間に再生を ${recent.length} 回開始`,
        videoId: null,
        videoTitle: null,
        evidence: evidence(
          { starts: recent.length },
          recent.map((s) => s.id),
          sessions,
        ),
      });
    }
    const agents = new Map<string, SessionInfo>();
    for (const s of list) {
      if (s.userAgent && !agents.has(s.userAgent)) agents.set(s.userAgent, s);
    }
    const dv = THRESHOLDS.devices;
    const deviceLevel = level(agents.size, dv.warn, dv.block);
    if (deviceLevel) {
      out.push({
        username,
        rule: "devices",
        severity: deviceLevel,
        summary: `30 分間に ${agents.size} 種類の端末・ブラウザから再生`,
        videoId: null,
        videoTitle: null,
        evidence: evidence(
          { devices: agents.size },
          [...agents.values()].map((s) => s.id),
          sessions,
        ),
      });
    }
  }
  return out;
}

/* ─────────────────────────── combined ─────────────────────────── */

/**
 * Warnings of several different rules close together: each alone is weak,
 * together they are not. Counts this round's warnings and the open ones
 * seen within the window.
 */
const NOT_COMBINED = new Set<RuleId>(["forbidden"]);

function combined(input: DetectInput, findings: Finding[]): Finding[] {
  const rules = new Map<string, Set<RuleId>>();
  const add = (username: string, rule: RuleId) => {
    if (rule === "combined" || NOT_COMBINED.has(rule)) return;
    let set = rules.get(username);
    if (!set) rules.set(username, (set = new Set()));
    set.add(rule);
  };
  for (const w of input.openWarnings) {
    if (input.now - w.lastSeen <= 30 * MINUTE) add(w.username, w.rule);
  }
  for (const f of findings) add(f.username, f.rule);
  const out: Finding[] = [];
  for (const [username, set] of rules) {
    if (set.size < THRESHOLDS.combined.rules) continue;
    if (findings.some((f) => f.username === username && f.severity === "block"))
      continue;
    const names = [...set].map((r) => RULE_TEXT[r]);
    out.push({
      username,
      rule: "combined",
      severity: "block",
      summary: `30 分以内に ${set.size} 種類の警告: ${names.join("、")}`,
      videoId: null,
      videoTitle: null,
      evidence: { counts: { rules: set.size }, sessionIds: [], codes: [] },
    });
  }
  return out;
}

/* ───────────────────────────── all ───────────────────────────── */

/** Everything suspicious in the window, at most one finding per user and rule. */
export function detect(input: DetectInput): Finding[] {
  const sessions = new Map(
    [...input.sessions, ...input.started].map((s) => [s.id, s]),
  );
  const findings = [
    ...fastRuns(input, sessions),
    ...heartbeatRules(input, sessions),
    ...refusalRules(input, sessions),
    ...sessionRules(input, sessions),
  ];
  // fast-run is per video: keep each user's worst, a block over a
  // warning, then the longer run.
  const best = new Map<string, Finding>();
  const rank = (f: Finding) =>
    (f.severity === "block" ? 1e12 : 0) + (f.evidence.counts.mediaSeconds ?? 0);
  for (const f of findings) {
    const key = `${f.username}\n${f.rule}`;
    const had = best.get(key);
    if (!had || rank(f) > rank(had)) best.set(key, f);
  }
  const unique = [...best.values()];
  return [...unique, ...combined(input, unique)];
}
