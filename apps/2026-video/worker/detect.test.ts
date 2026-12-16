import { describe, expect, it } from "vitest";

import { playerless, THRESHOLDS } from "../lib/alert-rules.ts";
import {
  detect,
  type DetectInput,
  type Finding,
  inOrderRuns,
  type RefusalCount,
  type ServedFetch,
  type SessionInfo,
  tooFast,
} from "./detect.ts";

const T0 = 1_800_000_000_000;
const VIDEO = "11111111-1111-4111-8111-111111111111";
const UA = "Mozilla/5.0 (X11; Linux x86_64) Chrome/140.0";

function session(over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: "s1",
    username: "alice",
    videoId: VIDEO,
    videoTitle: "文化祭 本番",
    code: "ABC123",
    createdAt: T0,
    heartbeats: 0,
    userAgent: UA,
    ...over,
  };
}

function input(over: Partial<DetectInput>): DetectInput {
  return {
    now: T0 + 30 * 60_000,
    served: [],
    refusals: [],
    started: [],
    sessions: [],
    openWarnings: [],
    ...over,
  };
}

const only = (findings: Finding[], rule: string) =>
  findings.filter((f) => f.rule === rule);

/**
 * The real player (components/player/): it keeps 30 s buffered ahead of
 * the playhead, asks for one piece at a time (at most every second), beats
 * every 15 s reporting its position, and plays at `speed`. `seekEvery`
 * jumps the playhead forward by `seekBy` seconds every so many seconds.
 */
function simulatePlayer(options: {
  wallSeconds: number;
  speed?: number;
  seekEvery?: number;
  seekBy?: number;
  sessionId?: string;
  username?: string;
  start?: number;
}): { served: ServedFetch[]; session: SessionInfo } {
  const speed = options.speed ?? 1;
  const start = options.start ?? T0;
  const id = options.sessionId ?? "s1";
  const username = options.username ?? "alice";
  const served: ServedFetch[] = [];
  const have = new Set<number>();
  let position = 0;
  let reported: number | null = null;
  let lastBeat: number | null = null;
  let beats = 0;
  for (let t = 0; t < options.wallSeconds; t++) {
    if (t > 0 && t % 15 === 0) {
      reported = position;
      lastBeat = t;
      beats += 1;
    }
    if (options.seekEvery && t > 0 && t % options.seekEvery === 0) {
      position += options.seekBy ?? 20;
    }
    // One request a second at most: the next missing piece within 30 s.
    const next = Math.floor(position / 4);
    for (let k = next; k * 4 < position + 30; k++) {
      if (have.has(k)) continue;
      have.add(k);
      served.push({
        sessionId: id,
        username,
        videoId: VIDEO,
        pieceIndex: k,
        at: start + t * 1000,
        pieceStart: k * 4,
        position: reported,
        beatAge: lastBeat === null ? null : t - lastBeat,
        beats,
      });
      break;
    }
    // Playing needs the piece under the playhead.
    if (have.has(Math.floor(position / 4))) position += speed;
  }
  return {
    served,
    session: session({ id, username, createdAt: start, heartbeats: beats }),
  };
}

/** A script fetching pieces in order every `everyMs`, with no heartbeats. */
function simulateDownloader(options: {
  pieces: number;
  everyMs: number;
  sessionId?: string;
  start?: number;
  beats?: { position: number; ageSeconds: number } | null;
}): ServedFetch[] {
  const start = options.start ?? T0;
  return Array.from({ length: options.pieces }, (_, k) => ({
    sessionId: options.sessionId ?? "s1",
    username: "alice",
    videoId: VIDEO,
    pieceIndex: k,
    at: start + k * options.everyMs,
    pieceStart: k * 4,
    position: options.beats?.position ?? null,
    beatAge: options.beats?.ageSeconds ?? null,
    beats: null,
  }));
}

describe("the real player never trips anything", () => {
  it.each([
    ["1×", { speed: 1 }],
    ["2×", { speed: 2 }],
    [
      "2× while skipping ahead within the buffer",
      { speed: 2, seekEvery: 5, seekBy: 15 },
    ],
    ["skimming in big jumps", { speed: 1, seekEvery: 10, seekBy: 120 }],
  ])("%s for 25 minutes", (_name, options) => {
    const { served, session: s } = simulatePlayer({
      wallSeconds: 25 * 60,
      ...options,
    });
    const findings = detect(
      input({ now: T0 + 25 * 60_000, served, started: [s] }),
    );
    expect(findings).toEqual([]);
  });

  it("its playback is not playerless", () => {
    const { served } = simulatePlayer({ wallSeconds: 600, speed: 2 });
    const share =
      served.filter((f) =>
        playerless({
          pieceStart: f.pieceStart,
          position: f.position,
          beatAge: f.beatAge,
          sessionAgeSeconds: (f.at - T0) / 1000,
        }),
      ).length / served.length;
    expect(share).toBeLessThan(0.05);
  });

  it("is not caught by no-heartbeat before its first beat", () => {
    // 40 pieces in the first 14 s (seeking around), checked at 14 s.
    const served = simulateDownloader({ pieces: 40, everyMs: 350 });
    const findings = detect(
      input({ now: T0 + 14_000, served, started: [session()] }),
    );
    expect(only(findings, "no-heartbeat")).toEqual([]);
  });
});

describe("fast-run", () => {
  it("measures in-order runs, ignoring refetches and gaps", () => {
    const fetches = [
      ...simulateDownloader({ pieces: 10, everyMs: 1000 }),
      // A refetch of piece 3 (another size) and a jump to 50.
      {
        ...simulateDownloader({ pieces: 4, everyMs: 1000 })[3],
        at: T0 + 20_000,
      },
      ...simulateDownloader({ pieces: 60, everyMs: 1000 }).slice(50),
    ];
    const runs = inOrderRuns(fetches, new Map([["s1", T0]]));
    expect(runs.map((r) => r.pieces)).toEqual([10, 10]);
    expect(runs[0]).toMatchObject({ mediaSeconds: 40, wallSeconds: 9 });
  });

  it("flags only runs faster than 2.5× plus a minute of slack", () => {
    expect(tooFast({ mediaSeconds: 2 * 600 + 30, wallSeconds: 600 })).toBe(
      false,
    );
    expect(tooFast({ mediaSeconds: 2.5 * 600 + 60, wallSeconds: 600 })).toBe(
      true,
    );
  });

  it("blocks a script at the rate limit (3×) with no player", () => {
    // 45 pieces a minute; 10 min of video takes 3:20.
    const served = simulateDownloader({ pieces: 160, everyMs: 1334 });
    const findings = detect(
      input({ now: T0 + 4 * 60_000, served, started: [session()] }),
    );
    const fast = only(findings, "fast-run");
    expect(fast).toHaveLength(1);
    expect(fast[0]).toMatchObject({ severity: "block", videoId: VIDEO });
    expect(fast[0].evidence.codes).toEqual(["ABC123"]);
  });

  it("only warns just under the block length (near miss)", () => {
    const served = simulateDownloader({ pieces: 149, everyMs: 1334 });
    const fast = only(
      detect(input({ now: T0 + 4 * 60_000, served, started: [session()] })),
      "fast-run",
    );
    expect(fast).toHaveLength(1);
    expect(fast[0].severity).toBe("warning");
  });

  it("only warns when a player is behind the run", () => {
    // Heartbeats close by and a position near the pieces.
    const served = simulateDownloader({ pieces: 200, everyMs: 1334 }).map(
      (f) => ({ ...f, position: f.pieceStart! - 20, beatAge: 5 }),
    );
    const fast = only(
      detect(
        input({
          now: T0 + 5 * 60_000,
          served,
          started: [session({ heartbeats: 20 })],
        }),
      ),
      "fast-run",
    );
    expect(fast[0].severity).toBe("warning");
  });

  it("is not dodged by restarting: runs span playbacks", () => {
    const served = simulateDownloader({ pieces: 160, everyMs: 1334 }).map(
      (f) => ({ ...f, sessionId: `s${Math.floor(f.pieceIndex / 40)}` }),
    );
    const sessions = [0, 1, 2, 3].map((n) =>
      session({ id: `s${n}`, code: `CODE${n}`, createdAt: T0 + n * 53_000 }),
    );
    const fast = only(
      detect(input({ now: T0 + 4 * 60_000, served, started: sessions })),
      "fast-run",
    );
    expect(fast[0].severity).toBe("block");
    expect(fast[0].evidence.sessionIds).toHaveLength(4);
  });

  it("ignores a run under 4 minutes of video", () => {
    const served = simulateDownloader({ pieces: 59, everyMs: 500 });
    expect(
      only(
        detect(input({ served, started: [session({ heartbeats: 9 })] })),
        "fast-run",
      ),
    ).toEqual([]);
  });
});

describe("heartbeats", () => {
  it("blocks pieces with no heartbeat at all", () => {
    const served = simulateDownloader({ pieces: 30, everyMs: 2000 });
    const findings = detect(
      input({ now: T0 + 70_000, served, started: [session()] }),
    );
    expect(only(findings, "no-heartbeat")[0]?.severity).toBe("block");
  });

  it("warns below the block count, and not before 45 s", () => {
    const served = simulateDownloader({ pieces: 29, everyMs: 1000 });
    const at = (s: number) =>
      only(
        detect(input({ now: T0 + s * 1000, served, started: [session()] })),
        "no-heartbeat",
      );
    expect(at(44)).toEqual([]);
    expect(at(46)[0]?.severity).toBe("warning");
    expect(at(120)[0]?.severity).toBe("warning");
  });

  it("does nothing once the playback has beaten", () => {
    const served = simulateDownloader({ pieces: 60, everyMs: 1000 });
    expect(
      only(
        detect(
          input({
            now: T0 + 120_000,
            served,
            started: [session({ heartbeats: 1 })],
          }),
        ),
        "no-heartbeat",
      ),
    ).toEqual([]);
  });

  // 100 pieces over 396 s, the counter going from `from` to `to`.
  const sparse = (from: number, to: number, lifetime: number) =>
    only(
      detect(
        input({
          now: T0 + 400_000,
          served: simulateDownloader({ pieces: 100, everyMs: 4000 }).map(
            (f, i) => ({
              ...f,
              beats: from + Math.floor(((to - from) * i) / 99),
            }),
          ),
          started: [session({ heartbeats: lifetime })],
        }),
      ),
      "sparse-heartbeat",
    );

  it("warns (never blocks) on far too few heartbeats while fetching", () => {
    expect(sparse(0, 2, 2)[0]?.severity).toBe("warning");
    // Ten before the fetching began don't hide one during it.
    expect(sparse(10, 11, 11)[0]?.severity).toBe("warning");
    // One a minute (a throttled background tab) is fine.
    expect(sparse(0, 6, 6)).toEqual([]);
    expect(sparse(10, 16, 16)).toEqual([]);
  });

  it("falls back to the playback's count on rows without one", () => {
    const served = simulateDownloader({ pieces: 100, everyMs: 4000 });
    const at = (heartbeats: number) =>
      only(
        detect(
          input({
            now: T0 + 400_000,
            served,
            started: [session({ heartbeats })],
          }),
        ),
        "sparse-heartbeat",
      );
    expect(at(2)[0]?.severity).toBe("warning");
    expect(at(6)).toEqual([]);
  });

  it("measures the counter over its own rows when older rows lack it", () => {
    // Right after the deploy: 90 rows (360 s) logged without the counter,
    // then 10 rows (36 s) with it, beating once. A healthy playback.
    const mixed = (lifetime: number, newFrom = 90) =>
      only(
        detect(
          input({
            now: T0 + 400_000,
            served: simulateDownloader({ pieces: 100, everyMs: 4000 }).map(
              (f, i) => ({
                ...f,
                beats: i < newFrom ? null : 30 + (i === 99 ? 1 : 0),
              }),
            ),
            started: [session({ heartbeats: lifetime })],
          }),
        ),
        "sparse-heartbeat",
      );
    expect(mixed(31)).toEqual([]);
    // Enough counter rows to span the minimum: judged on them alone.
    expect(mixed(31, 20)[0]?.severity).toBe("warning");
  });
});

function refusals(
  reason: string,
  n: number,
  window: "in5Min" | "in10Min" = "in10Min",
): RefusalCount {
  return {
    username: "alice",
    reason,
    in5Min: window === "in5Min" ? n : 0,
    in10Min: n,
    in30Min: n,
    sessionIds: { in5Min: ["s1"], in10Min: ["s1"] },
  };
}

describe("refusals", () => {
  const rules = (r: RefusalCount[]) =>
    detect(input({ refusals: r, sessions: [session()] })).map((f) => [
      f.rule,
      f.severity,
    ]);
  const t = THRESHOLDS;

  it.each([
    ["rate", "rate", t.rate.warnIn5Min, t.rate.blockIn5Min, "in5Min"],
    [
      "parallel",
      "parallel",
      t.parallel.warnIn10Min,
      t.parallel.blockIn10Min,
      "in10Min",
    ],
    [
      "ticket-forged",
      "ticket-forged",
      t.ticketForged.warnIn10Min,
      t.ticketForged.blockIn10Min,
      "in10Min",
    ],
    [
      "probing",
      "not-found",
      t.probing.warnIn10Min,
      t.probing.blockIn10Min,
      "in10Min",
    ],
  ] as const)(
    "%s: warn, block and the near misses",
    (rule, reason, warn, block, window) => {
      expect(rules([refusals(reason, warn - 1, window)])).toEqual([]);
      expect(rules([refusals(reason, warn, window)])).toEqual([
        [rule, "warning"],
      ]);
      expect(rules([refusals(reason, block - 1, window)])).toEqual([
        [rule, "warning"],
      ]);
      expect(rules([refusals(reason, block, window)])).toEqual([
        [rule, "block"],
      ]);
    },
  );

  it("only ever warns on requests with no Sec-Fetch-Site", () => {
    expect(rules([refusals("forbidden", 0)])).toEqual([]);
    expect(rules([refusals("forbidden", 1)])).toEqual([
      ["forbidden", "warning"],
    ]);
    expect(rules([refusals("forbidden", 5000)])).toEqual([
      ["forbidden", "warning"],
    ]);
  });

  it("ignores what another site sends a viewer's browser to", () => {
    expect(rules([refusals("cross-site", 5000)])).toEqual([]);
  });

  it("links the playbacks of the rule's own window", () => {
    const count: RefusalCount = {
      ...refusals("not-found", 30),
      sessionIds: { in5Min: [], in10Min: ["s2"] },
    };
    const findings = detect(
      input({
        refusals: [count],
        sessions: [session(), session({ id: "s2", code: "NEW222" })],
      }),
    );
    expect(findings[0].evidence.codes).toEqual(["NEW222"]);
  });

  it("only ever warns on expired tickets", () => {
    expect(rules([refusals("ticket-expired", 19)])).toEqual([]);
    expect(rules([refusals("ticket-expired", 500)])).toEqual([
      ["ticket-expired", "warning"],
    ]);
  });

  it("counts 400s and 404s together as probing", () => {
    expect(
      rules([refusals("not-found", 15), refusals("bad-request", 15)]),
    ).toEqual([["probing", "block"]]);
  });

  it("ignores refusals that are the server's doing", () => {
    expect(
      rules([
        refusals("busy-1080", 500),
        refusals("busy", 500),
        refusals("replaced", 500),
      ]),
    ).toEqual([]);
  });

  it("the most a backing-off player can be refused never blocks", () => {
    // ≥1 s between requests after a refusal: 300 in 5 minutes at most.
    expect(rules([refusals("rate", 300, "in5Min")])).toEqual([
      ["rate", "warning"],
    ]);
  });
});

describe("starts and devices", () => {
  const starts = (n: number, agents: number, spanMs = 9 * 60_000) =>
    Array.from({ length: n }, (_, i) =>
      session({
        id: `s${i}`,
        code: `C${i}`,
        createdAt: T0 + 30 * 60_000 - spanMs + (i * spanMs) / Math.max(1, n),
        userAgent: `${UA} device-${i % agents}`,
      }),
    );
  const found = (s: SessionInfo[]) =>
    detect(input({ started: s })).map((f) => [f.rule, f.severity]);

  it("warns on many starts, blocks on far more, in 10 minutes", () => {
    const t = THRESHOLDS.starts;
    expect(found(starts(t.warnIn10Min - 1, 1))).toEqual([]);
    expect(found(starts(t.warnIn10Min, 1))).toEqual([["starts", "warning"]]);
    expect(found(starts(t.blockIn10Min - 1, 1))).toEqual([
      ["starts", "warning"],
    ]);
    expect(found(starts(t.blockIn10Min, 1))).toEqual([["starts", "block"]]);
    // Spread over 20 minutes: half of them in any 10.
    expect(found(starts(t.blockIn10Min, 1, 20 * 60_000))).toEqual([
      ["starts", "warning"],
    ]);
  });

  it("counts different browsers in 30 minutes", () => {
    expect(found(starts(2, 2))).toEqual([]);
    expect(found(starts(3, 3))).toEqual([["devices", "warning"]]);
    expect(found(starts(4, 4))).toEqual([["devices", "warning"]]);
    expect(found(starts(5, 5))).toEqual([["devices", "block"]]);
  });

  it("does not count playbacks only looked up for other rules", () => {
    expect(
      detect(input({ sessions: starts(60, 6) })).map((f) => f.rule),
    ).toEqual([]);
  });
});

describe("combined", () => {
  it("does not count requests with no Sec-Fetch-Site", () => {
    const now = T0 + 30 * 60_000;
    const findings = detect(
      input({
        now,
        refusals: [refusals("forbidden", 1), refusals("ticket-expired", 20)],
        openWarnings: [
          { username: "alice", rule: "devices", lastSeen: now - 60_000 },
        ],
      }),
    );
    expect(only(findings, "combined")).toEqual([]);
  });

  it("blocks on three different warnings within 30 minutes", () => {
    const now = T0 + 30 * 60_000;
    const findings = detect(
      input({
        now,
        refusals: [refusals("parallel", 3), refusals("ticket-expired", 20)],
        openWarnings: [
          {
            username: "alice",
            rule: "sparse-heartbeat",
            lastSeen: now - 60_000,
          },
        ],
      }),
    );
    expect(only(findings, "combined")).toMatchObject([
      { severity: "block", username: "alice" },
    ]);
  });

  it("near miss: two rules, or an old third one", () => {
    const now = T0 + 30 * 60_000;
    const base = {
      now,
      refusals: [refusals("parallel", 3), refusals("ticket-expired", 20)],
    };
    expect(only(detect(input(base)), "combined")).toEqual([]);
    expect(
      only(
        detect(
          input({
            ...base,
            openWarnings: [
              {
                username: "alice",
                rule: "devices",
                lastSeen: now - 31 * 60_000,
              },
            ],
          }),
        ),
        "combined",
      ),
    ).toEqual([]);
  });

  it("is not added when the user is being blocked anyway", () => {
    const findings = detect(
      input({
        refusals: [
          refusals("ticket-forged", 5),
          refusals("ticket-expired", 20),
          refusals("not-found", 5),
        ],
      }),
    );
    expect(only(findings, "combined")).toEqual([]);
  });
});

describe("findings", () => {
  const OTHER = "22222222-2222-4222-8222-222222222222";
  const fastOn = (served: ServedFetch[]) =>
    only(
      detect(input({ now: T0 + 4 * 60_000, served, started: [session()] })),
      "fast-run",
    );

  it("are one per user and rule, a block over a warning", () => {
    const a = simulateDownloader({ pieces: 160, everyMs: 1334 });
    const b = simulateDownloader({ pieces: 100, everyMs: 1334 }).map((f) => ({
      ...f,
      videoId: OTHER,
    }));
    // Each alone: b warns, a blocks.
    expect(fastOn(b).map((f) => f.severity)).toEqual(["warning"]);
    expect(fastOn(a).map((f) => f.severity)).toEqual(["block"]);
    for (const served of [
      [...b, ...a],
      [...a, ...b],
    ]) {
      const fast = fastOn(served);
      expect(fast).toHaveLength(1);
      expect(fast[0]).toMatchObject({ videoId: VIDEO, severity: "block" });
    }
  });

  it("keep the longer run of two warnings, whichever comes first", () => {
    const short = simulateDownloader({ pieces: 100, everyMs: 1334 }).map(
      (f) => ({ ...f, videoId: OTHER }),
    );
    const long = simulateDownloader({ pieces: 140, everyMs: 1334 });
    expect(fastOn(long).map((f) => f.severity)).toEqual(["warning"]);
    for (const served of [
      [...short, ...long],
      [...long, ...short],
    ]) {
      expect(fastOn(served)[0].videoId).toBe(VIDEO);
    }
  });

  it("keep users apart", () => {
    const served = [
      ...simulateDownloader({ pieces: 30, everyMs: 1000 }),
      ...simulateDownloader({ pieces: 30, everyMs: 1000, sessionId: "s2" }).map(
        (f) => ({ ...f, username: "bob" }),
      ),
    ];
    const findings = detect(
      input({
        now: T0 + 90_000,
        served,
        started: [session(), session({ id: "s2", username: "bob" })],
      }),
    );
    expect(findings.map((f) => f.username).sort()).toEqual(["alice", "bob"]);
  });
});
