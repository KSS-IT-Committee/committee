import { describe, expect, it } from "vitest";

import {
  discordMessage,
  escapeDiscord,
  GLOBAL_MAX,
  type PendingAlert,
  planNotifications,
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

  it("folds what is over 10 in 10 minutes into one summary, blocks first", () => {
    const pending = Array.from({ length: 14 }, (_, i) =>
      alert({
        id: i + 1,
        username: `u${i}`,
        severity: i < 12 ? "warning" : "block",
        lastSeen: NOW - (20 - i) * 1000,
      }),
    );
    const plan = planNotifications(pending, [NOW - 60_000], new Map(), NOW);
    expect(plan.send).toHaveLength(GLOBAL_MAX - 1);
    expect(ids(plan.send).slice(0, 2)).toEqual([13, 14]);
    expect(plan.summarize).toHaveLength(14 - (GLOBAL_MAX - 1));
    // Messages older than the window don't count.
    expect(
      planNotifications(pending, [NOW - 11 * 60_000], new Map(), NOW).send,
    ).toHaveLength(GLOBAL_MAX);
  });
});
