import { describe, expect, it, vi } from "vitest";

import {
  discordMessage,
  escapeDiscord,
  GLOBAL_MAX,
  grewSince,
  type PendingAlert,
  planNotifications,
  post,
  summaryMessage,
} from "./notify.ts";

const NOW = Date.UTC(2026, 9, 3, 1, 23, 45); // 10:23 in Tokyo

function alert(over: Partial<PendingAlert> = {}): PendingAlert {
  return {
    id: 7,
    username: "alice",
    rule: "fast-run",
    severity: "block",
    summary: "720 秒分を 200 秒で順番に取得（再生画面の応答なし 100%）",
    videoTitle: "文化祭 本番",
    firstSeen: NOW - 5 * 60_000,
    lastSeen: NOW,
    notifiedBefore: false,
    ...over,
  };
}

describe("discordMessage", () => {
  it("has the rule, login ID, video, Tokyo time and a link, nothing else", () => {
    const message = discordMessage(alert(), "https://video.example.com");
    expect(message.allowed_mentions).toEqual({ parse: [] });
    expect(message.flags).toBe(4);
    expect(message.content).toBe(
      [
        "【video】自動ブロック: 再生より速い連続取得",
        "ユーザー: alice",
        "動画: 文化祭 本番",
        "内容: 720 秒分を 200 秒で順番に取得（再生画面の応答なし 100%）",
        "時刻: 2026/10/03 10:23",
        "このユーザーは全ての動画を見られなくなりました。解除は管理ページから。",
        "https://video.example.com/admin/warnings/7",
      ].join("\n"),
    );
  });

  it("says warning, and continued, and leaves out what it doesn't have", () => {
    const first = discordMessage(
      alert({ severity: "warning", videoTitle: null }),
      null,
    ).content;
    expect(first.split("\n")[0]).toBe("【video】警告: 再生より速い連続取得");
    expect(first).not.toContain("動画:");
    expect(first).not.toContain("http");
    expect(
      discordMessage(alert({ severity: "warning", notifiedBefore: true }), null)
        .content,
    ).toMatch(/^【video】警告（続いています）/);
  });

  it("can't ping anyone or format anything from a title", () => {
    const content = discordMessage(
      alert({
        videoTitle:
          "@everyone **見て** <@123> https://evil.example [x](y)\nnext",
      }),
      null,
    ).content;
    expect(content).not.toContain("@everyone");
    expect(content).not.toContain("**");
    expect(content).not.toContain("https://evil");
    expect(content).not.toMatch(/動画: .*\n(?!内容)/);
  });
});

describe("escapeDiscord", () => {
  it("shortens long text", () => {
    expect(escapeDiscord("あ".repeat(300), 10)).toBe(`${"あ".repeat(9)}…`);
  });
});

describe("summaryMessage", () => {
  it("counts alerts, users and blocks, with the list's link", () => {
    const content = summaryMessage(
      [
        alert({ id: 1 }),
        alert({ id: 2, severity: "warning" }),
        alert({ id: 3, username: "bob", severity: "warning" }),
      ],
      "https://video.example.com",
    ).content;
    expect(content).toContain("3 件（2 人、うち自動ブロック 1 件）");
    expect(content).toContain("https://video.example.com/admin/warnings");
  });
});

describe("planNotifications", () => {
  const ids = (list: PendingAlert[]) => list.map((a) => a.id);

  it("sends new alerts", () => {
    const plan = planNotifications([alert()], [], new Map(), NOW);
    expect(ids(plan.send)).toEqual([7]);
  });

  it("holds a warning of the same user and rule for 10 minutes", () => {
    const sent = new Map([["alice\nfast-run", NOW - 9 * 60_000]]);
    const warning = alert({ severity: "warning" });
    expect(ids(planNotifications([warning], [], sent, NOW).wait)).toEqual([7]);
    const later = new Map([["alice\nfast-run", NOW - 10 * 60_000]]);
    expect(ids(planNotifications([warning], [], later, NOW).send)).toEqual([7]);
    // Another rule or user is not held.
    expect(
      ids(
        planNotifications(
          [alert({ severity: "warning", rule: "rate" })],
          [],
          sent,
          NOW,
        ).send,
      ),
    ).toEqual([7]);
  });

  it("holds a new warning for a minute, in case it becomes a block", () => {
    const fresh = alert({ severity: "warning", firstSeen: NOW - 30_000 });
    expect(ids(planNotifications([fresh], [], new Map(), NOW).wait)).toEqual([
      7,
    ]);
    expect(
      ids(planNotifications([fresh], [], new Map(), NOW + 30_000).send),
    ).toEqual([7]);
    // A block, or a warning already sent once, doesn't wait for that.
    expect(
      ids(
        planNotifications(
          [alert({ firstSeen: NOW - 1000 })],
          [],
          new Map(),
          NOW,
        ).send,
      ),
    ).toEqual([7]);
  });

  it("never holds a block", () => {
    const sent = new Map([["alice\nfast-run", NOW - 60_000]]);
    expect(ids(planNotifications([alert()], [], sent, NOW).send)).toEqual([7]);
  });

  it("sends one of a user's duplicates per round", () => {
    const plan = planNotifications(
      [
        alert({ id: 1, severity: "warning" }),
        alert({ id: 2, severity: "warning" }),
      ],
      [],
      new Map(),
      NOW,
    );
    expect(ids(plan.send)).toEqual([1]);
    expect(ids(plan.wait)).toEqual([2]);
  });

  const many = (n: number) =>
    Array.from({ length: n }, (_, i) =>
      alert({
        id: i + 1,
        username: `u${i}`,
        severity: i < n - 2 ? "warning" : "block",
        lastSeen: NOW - (20 - i) * 1000,
      }),
    );
  const messages = (plan: ReturnType<typeof planNotifications>) =>
    plan.send.length + (plan.summarize.length > 0 ? 1 : 0);

  it("posts at most 10 messages in 10 minutes, a summary counting as one", () => {
    // 11 due, nothing posted lately: 9 alone, then one summary of 2.
    const plan = planNotifications(many(11), [], new Map(), NOW);
    expect(messages(plan)).toBe(GLOBAL_MAX);
    expect(plan.send).toHaveLength(GLOBAL_MAX - 1);
    expect(ids(plan.send).slice(0, 2)).toEqual([10, 11]); // blocks first
    expect(plan.summarize).toHaveLength(2);
    // Exactly as many as there are slots: no summary needed.
    expect(planNotifications(many(10), [], new Map(), NOW)).toMatchObject({
      summarize: [],
    });
    // One posted lately: 8 alone and a summary.
    const later = planNotifications(many(14), [NOW - 60_000], new Map(), NOW);
    expect(messages(later)).toBe(GLOBAL_MAX - 1);
    expect(later.summarize).toHaveLength(6);
  });

  it("holds everything, blocks too, once the 10 slots are used", () => {
    const full = Array.from({ length: GLOBAL_MAX }, (_, i) => NOW - i * 1000);
    const plan = planNotifications(many(3), full, new Map(), NOW);
    expect(plan.send).toEqual([]);
    expect(plan.summarize).toEqual([]);
    expect(ids(plan.wait)).toEqual([2, 3, 1]);
    // Posts older than the window don't count.
    const old = full.map((t) => t - 11 * 60_000);
    expect(planNotifications(many(3), old, new Map(), NOW).send).toHaveLength(
      3,
    );
  });
});

describe("grewSince", () => {
  it("is true only when the main count went up since it was sent", () => {
    expect(grewSince({ pieces: 20 }, { pieces: 21 })).toBe(true);
    expect(grewSince({ pieces: 21 }, { pieces: 21 })).toBe(false);
    expect(grewSince({ pieces: 21 }, { pieces: 19 })).toBe(false);
    // Never sent: the first message is due anyway.
    expect(grewSince(null, { pieces: 21 })).toBe(false);
    // fast-run's main count is the video length, not the time it took.
    expect(
      grewSince(
        { mediaSeconds: 400, wallSeconds: 100 },
        { mediaSeconds: 400, wallSeconds: 160 },
      ),
    ).toBe(false);
    expect(
      grewSince({ mediaSeconds: 400 }, { mediaSeconds: 404, wallSeconds: 1 }),
    ).toBe(true);
  });
});

describe("post", () => {
  it("asks Discord to confirm it saved the message, keeping other parameters", async () => {
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push(url);
        return new Response('{"id":"1"}', { status: 200 });
      }),
    );
    const ok = await post(
      "https://discord.example/api/webhooks/1/x?thread_id=9",
      discordMessage(alert(), null),
    );
    expect(ok).toBe(true);
    const url = new URL(calls[0]);
    expect(url.searchParams.get("wait")).toBe("true");
    expect(url.searchParams.get("thread_id")).toBe("9");
    vi.unstubAllGlobals();
  });

  it("gives up at once on a 4xx other than 429", async () => {
    const fetch = vi.fn(async () => new Response("no", { status: 404 }));
    vi.stubGlobal("fetch", fetch);
    expect(
      await post("https://d.example/w", discordMessage(alert(), null)),
    ).toBe(false);
    expect(fetch).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
  });
});
