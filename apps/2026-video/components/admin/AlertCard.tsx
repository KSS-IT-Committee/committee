import Link from "next/link";

import { acknowledgeAlert, liftBlock } from "@/app/admin/warnings/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import type { AlertRecord } from "@/lib/blocks";
import { formatDateTime } from "@/lib/format";

/** Names for the numbers in an alert's evidence (worker/detect.ts). */
const COUNT_TEXT: Record<string, string> = {
  mediaSeconds: "順番に取得した動画の長さ（秒）",
  wallSeconds: "かかった時間（秒）",
  pieces: "取得した部分の数",
  playerlessPercent: "再生画面の応答がなかった割合（%）",
  spanSeconds: "取得していた時間（秒）",
  heartbeats: "再生画面の応答の回数",
  refused: "拒否された回数",
  starts: "再生を開始した回数",
  devices: "端末・ブラウザの数",
  rules: "警告の種類の数",
};

// The database keeps evidence as jsonb, which reorders keys: show them in
// COUNT_TEXT's order.
const COUNT_KEYS = Object.keys(COUNT_TEXT);
const countOrder = (key: string) =>
  COUNT_KEYS.includes(key) ? COUNT_KEYS.indexOf(key) : COUNT_KEYS.length;

const INPUT =
  "rounded border border-neutral-400 bg-transparent px-2 py-1 text-sm";

/** One warning or block, with its evidence and what an uploader can do. */
export function AlertCard({
  alert,
  codes,
}: {
  alert: AlertRecord;
  /** Codes of the evidence's playbacks still on record, by playback id. */
  codes: Map<string, string>;
}) {
  const open = alert.acknowledgedAt === null;
  const blockActive = alert.block !== null && alert.block.liftedAt === null;
  return (
    <article
      id={`alert-${alert.id}`}
      className={`space-y-2 rounded border p-3 ${
        open
          ? alert.severity === "block"
            ? "border-red-500"
            : "border-amber-500"
          : "border-neutral-300 dark:border-neutral-700"
      }`}
    >
      <header className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
        <span
          className={`rounded px-1.5 text-xs text-white ${
            alert.severity === "block" ? "bg-red-600" : "bg-amber-600"
          }`}
        >
          {alert.severity === "block" ? "自動ブロック" : "警告"}
        </span>
        <Link href={`/admin/warnings/${alert.id}`} className="font-semibold">
          {alert.ruleText}
        </Link>
        <span className="font-mono">
          <Link
            href={`/admin/playbacks?user=${encodeURIComponent(alert.username)}`}
            className="underline"
          >
            {alert.username}
          </Link>
        </span>
        <span className="text-sm text-neutral-500">
          {formatDateTime(alert.firstSeenAt)}
          {alert.lastSeenAt.getTime() - alert.firstSeenAt.getTime() > 60_000 &&
            `〜${formatDateTime(alert.lastSeenAt)}`}
        </span>
        <span className="text-sm">
          {open ? (
            <span className="text-red-700 dark:text-red-400">未対応</span>
          ) : (
            "対応済み"
          )}
        </span>
      </header>

      <p>{alert.summary}</p>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-0.5 text-sm">
        {alert.videoTitle && (
          <>
            <dt className="text-neutral-500">動画</dt>
            <dd>
              {alert.videoId ? (
                <Link
                  href={`/admin/playbacks?video=${alert.videoId}`}
                  className="underline"
                >
                  {alert.videoTitle}
                </Link>
              ) : (
                alert.videoTitle
              )}
            </dd>
          </>
        )}
        {Object.entries(alert.evidence.counts)
          .sort(([a], [b]) => countOrder(a) - countOrder(b))
          .map(([key, value]) => (
            <div key={key} className="contents">
              <dt className="text-neutral-500">{COUNT_TEXT[key] ?? key}</dt>
              <dd>{value.toLocaleString("ja-JP")}</dd>
            </div>
          ))}
        {alert.evidence.sessionIds.length > 0 && (
          <>
            <dt className="text-neutral-500">再生（コード）</dt>
            <dd className="flex flex-wrap gap-x-3 font-mono">
              {alert.evidence.sessionIds.map((id) =>
                codes.has(id) ? (
                  <Link
                    key={id}
                    href={`/admin/playbacks/${id}`}
                    className="underline"
                  >
                    {codes.get(id)}
                  </Link>
                ) : (
                  <span key={id} className="font-sans text-neutral-500">
                    （記録は削除済み）
                  </span>
                ),
              )}
            </dd>
          </>
        )}
        {alert.block && (
          <>
            <dt className="text-neutral-500">ブロック</dt>
            <dd>
              {formatDateTime(alert.block.createdAt)} から
              {alert.block.liftedAt ? (
                <>
                  {" "}
                  {formatDateTime(alert.block.liftedAt)} に{" "}
                  <span className="font-mono">{alert.block.liftedBy}</span>{" "}
                  が解除
                  {alert.block.liftNote && `（${alert.block.liftNote}）`}
                </>
              ) : (
                <span className="text-red-700 dark:text-red-400">
                  {" "}
                  ブロック中（全ての動画を再生できません）
                </span>
              )}
            </dd>
          </>
        )}
        {!open && alert.acknowledgedAt && (
          <>
            <dt className="text-neutral-500">確認</dt>
            <dd>
              {formatDateTime(alert.acknowledgedAt)}{" "}
              <span className="font-mono">{alert.acknowledgedBy}</span>
              {alert.ackNote && `（${alert.ackNote}）`}
            </dd>
          </>
        )}
        <dt className="text-neutral-500">Discord</dt>
        <dd>
          {alert.notifiedAt
            ? `${formatDateTime(alert.notifiedAt)} に通知`
            : "未通知"}
        </dd>
      </dl>

      {blockActive && alert.block ? (
        <ActionForm
          action={liftBlock}
          submitLabel="ブロックを解除"
          confirmLabel="本当に解除する"
          danger
        >
          <input type="hidden" name="blockId" value={alert.block.id} />
          <input
            name="note"
            maxLength={500}
            placeholder="メモ（任意）"
            aria-label="解除のメモ"
            className={`${INPUT} w-72`}
          />
        </ActionForm>
      ) : (
        open &&
        alert.severity === "warning" && (
          <ActionForm action={acknowledgeAlert} submitLabel="確認済みにする">
            <input type="hidden" name="alertId" value={alert.id} />
            <input
              name="note"
              maxLength={500}
              placeholder="メモ（任意）"
              aria-label="確認のメモ"
              className={`${INPUT} w-72`}
            />
          </ActionForm>
        )
      )}
    </article>
  );
}
