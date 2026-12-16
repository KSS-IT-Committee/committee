import type { Metadata } from "next";
import Link from "next/link";

import { AlertCard } from "@/components/admin/AlertCard";
import { uploaderOrNotFound } from "@/lib/access";
import { THRESHOLDS } from "@/lib/alert-rules";
import {
  ALERTS_PER_PAGE,
  listActiveBlocks,
  listAlerts,
  playbackCodes,
} from "@/lib/blocks";
import { formatDateTime } from "@/lib/format";
import { pageNumber } from "@/lib/playback-records";

export const metadata: Metadata = { title: "警告 | 映像配信委員会 動画共有" };

type Search = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim() || null;

const STATES = {
  open: "未対応",
  closed: "対応済み",
  all: "すべて",
} as const;
type State = keyof typeof STATES;

/**
 * Warnings and automatic blocks, newest first (docs/design.md, "Warnings and
 * blocks"): who, which rule, when, the evidence with links to the playbacks;
 * 解除 lifts a block, 確認済み closes a warning.
 */
export default async function WarningsPage({
  searchParams,
}: {
  searchParams: Promise<Search>;
}) {
  await uploaderOrNotFound();
  const search = await searchParams;
  const asked = one(search.state);
  const state: State = asked === "closed" || asked === "all" ? asked : "open";
  const username = one(search.user)?.slice(0, 32) ?? null;
  const page = pageNumber(one(search.page));

  const [{ alerts, more }, blocks] = await Promise.all([
    listAlerts({ state, username, page }),
    listActiveBlocks(),
  ]);
  const codes = await playbackCodes(alerts);
  const query = (next: {
    state?: State;
    page?: number;
    user?: string | null;
  }) => {
    const params = new URLSearchParams();
    const s = next.state ?? state;
    if (s !== "open") params.set("state", s);
    const u = next.user === undefined ? username : next.user;
    if (u) params.set("user", u);
    if ((next.page ?? 1) > 1) params.set("page", String(next.page));
    const text = params.toString();
    return text ? `/admin/warnings?${text}` : "/admin/warnings";
  };

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">警告</h1>
        <p className="text-sm text-neutral-500">
          視聴記録から不審な取得を自動で見つけたものです。強い・繰り返しのものは自動でブロックされ、そのユーザーは全ての動画を再生できなくなります。ブロックはアップローダーが解除するまで続きます。アップローダーはブロックされません（警告のみ）。
          同じ内容は Discord
          にも通知されます。対応済みのものは30日後に消えます。
        </p>
      </div>

      {blocks.length > 0 && (
        <div className="space-y-1">
          <h2 className="font-semibold">ブロック中のユーザー</h2>
          <ul className="text-sm">
            {blocks.map((block) => (
              <li key={block.id}>
                <span className="font-mono">{block.username}</span>{" "}
                {formatDateTime(block.createdAt)} から（{block.ruleText}）{" "}
                {block.alertId !== null && (
                  <Link
                    href={`/admin/warnings/${block.alertId}`}
                    className="underline"
                  >
                    詳細・解除
                  </Link>
                )}
              </li>
            ))}
          </ul>
        </div>
      )}

      <nav className="flex flex-wrap items-center gap-4 text-sm">
        {(Object.keys(STATES) as State[]).map((s) =>
          s === state ? (
            <span key={s} className="font-semibold">
              {STATES[s]}
            </span>
          ) : (
            <Link key={s} href={query({ state: s })} className="underline">
              {STATES[s]}
            </Link>
          ),
        )}
        {username && (
          <span>
            ユーザー <span className="font-mono">{username}</span> のみ{" "}
            <Link href={query({ user: null })} className="underline">
              条件を消す
            </Link>
          </span>
        )}
      </nav>

      {alerts.length === 0 ? (
        <p>
          {state === "open"
            ? "未対応の警告はありません。"
            : "警告はありません。"}
        </p>
      ) : (
        <div className="space-y-3">
          {alerts.map((alert) => (
            <AlertCard key={alert.id} alert={alert} codes={codes} />
          ))}
        </div>
      )}

      {(page > 1 || more) && (
        <nav className="flex gap-4 text-sm">
          {page > 1 && (
            <Link href={query({ page: page - 1 })} className="underline">
              ← 新しい{ALERTS_PER_PAGE}件
            </Link>
          )}
          <span className="text-neutral-500">{page} ページ目</span>
          {more && (
            <Link href={query({ page: page + 1 })} className="underline">
              古い{ALERTS_PER_PAGE}件 →
            </Link>
          )}
        </nav>
      )}

      <details className="text-sm">
        <summary className="cursor-pointer">検出のしくみ</summary>
        <p className="mt-2 text-neutral-500">
          約20秒ごとに直近30分の記録を調べます。普通の再生（2倍速や早送りを含む）では届かない値にしてあります。詳しくは
          docs/design.md の「Warnings and blocks」にあります。例:
          再生より速い連続取得は、動画 {THRESHOLDS.fastRun.warnSeconds / 60}{" "}
          分ぶんで警告、
          {THRESHOLDS.fastRun.blockSeconds / 60}{" "}
          分ぶんを再生画面の応答なしに取得するとブロックします。
        </p>
      </details>
    </section>
  );
}
