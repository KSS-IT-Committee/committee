import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  BlockBadge,
  playbackState,
  PlayedVideo,
} from "@/components/admin/PlaybackTable";
import { uploaderOrNotFound } from "@/lib/access";
import { formatSize } from "@/lib/admin-input";
import { formatDateTime, formatDuration, formatQualities } from "@/lib/format";
import {
  FETCH_REASON_TEXT,
  FETCH_STATUS_TEXT,
  FETCHES_PER_PAGE,
  getPlaybackRecord,
  listPieceFetches,
  pageNumber,
} from "@/lib/playback-records";
import { deviceLabel } from "@/lib/user-agent";

export const metadata: Metadata = {
  title: "視聴記録 | 映像配信委員会 動画共有",
};

const TIME = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  hour: "2-digit",
  minute: "2-digit",
  second: "2-digit",
});

/** One playback: who, what, how, and every piece request it made. */
export default async function PlaybackPage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  await uploaderOrNotFound();
  const { id } = await params;
  const record = await getPlaybackRecord(id);
  if (!record) notFound();
  const asked = (await searchParams).page;
  const page = pageNumber(Array.isArray(asked) ? asked[0] : asked);
  const { fetches, total } = await listPieceFetches(record.id, page);
  const first = (page - 1) * FETCHES_PER_PAGE;
  const pages = Math.max(1, Math.ceil(total / FETCHES_PER_PAGE));
  const pageLink = (p: number) =>
    p > 1
      ? `/admin/playbacks/${record.id}?page=${p}`
      : `/admin/playbacks/${record.id}`;
  const pager = pages > 1 && (
    <nav className="flex gap-4 text-sm">
      {page > 1 && (
        <Link href={pageLink(page - 1)} className="underline">
          ← 前の{FETCHES_PER_PAGE}件
        </Link>
      )}
      <span className="text-neutral-500">
        {page} / {pages} ページ
      </span>
      {page < pages && (
        <Link href={pageLink(page + 1)} className="underline">
          次の{FETCHES_PER_PAGE}件 →
        </Link>
      )}
    </nav>
  );

  return (
    <section className="space-y-6">
      <div>
        <Link href="/admin/playbacks" className="text-sm underline">
          ← 視聴記録
        </Link>
        <h1 className="text-2xl font-bold">
          再生 <span className="font-mono">{record.code}</span>
        </h1>
      </div>

      <dl className="grid max-w-2xl grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-neutral-500">視聴者</dt>
        <dd className="font-mono">
          <Link
            href={`/admin/playbacks?user=${encodeURIComponent(record.username)}`}
            className="underline"
          >
            {record.username}
          </Link>
          <BlockBadge username={record.username} blocked={record.userBlocked} />
        </dd>
        <dt className="text-neutral-500">透かしのコード</dt>
        <dd className="font-mono">{record.code}</dd>
        <dt className="text-neutral-500">動画</dt>
        <dd>
          <PlayedVideo record={record} />
        </dd>
        <dt className="text-neutral-500">開始</dt>
        <dd>{formatDateTime(record.createdAt)}</dd>
        <dt className="text-neutral-500">最後の通信</dt>
        <dd>{formatDateTime(record.lastSeenAt)}</dd>
        <dt className="text-neutral-500">状態</dt>
        <dd>
          {playbackState(record)}
          {record.endedAt && `（${formatDateTime(record.endedAt)}）`}
        </dd>
        <dt className="text-neutral-500">画質</dt>
        <dd>
          {record.qualities.length > 0
            ? formatQualities(record.qualities)
            : "—"}
        </dd>
        <dt className="text-neutral-500">送信 / 拒否</dt>
        <dd>
          {record.served} 個 / {record.refused} 回
        </dd>
        <dt className="text-neutral-500">プレーヤーの報告</dt>
        <dd>
          {record.heartbeats} 回
          {record.lastHeartbeatAt &&
            `（最後 ${formatDateTime(record.lastHeartbeatAt)}、位置 ${
              record.positionSeconds === null
                ? "—"
                : formatDuration(record.positionSeconds)
            }、先読み ${
              record.bufferedSeconds === null
                ? "—"
                : `${Math.round(record.bufferedSeconds)} 秒`
            }、${record.playing ? "再生中" : "停止中"}）`}
        </dd>
        <dt className="text-neutral-500">端末</dt>
        <dd>
          {deviceLabel(record.userAgent)}
          {record.userAgent && (
            <span className="block text-xs break-all text-neutral-500">
              {record.userAgent}
            </span>
          )}
        </dd>
      </dl>

      <div className="space-y-2">
        <h2 className="font-semibold">
          要求の記録（全 {total.toLocaleString("ja-JP")} 件
          {pages > 1 &&
            fetches.length > 0 &&
            `、${(first + 1).toLocaleString("ja-JP")}–${(first + fetches.length).toLocaleString("ja-JP")} 件目`}
          ）
        </h2>
        {pager}
        {fetches.length === 0 ? (
          <p className="text-sm">
            {total === 0
              ? "要求はありません。"
              : "このページに要求はありません。"}
          </p>
        ) : (
          <div className="overflow-x-auto">
            <table className="text-left text-sm [&_td]:pr-4 [&_th]:pr-4">
              <thead>
                <tr className="border-b border-neutral-300 dark:border-neutral-700">
                  <th className="py-1">時刻</th>
                  <th className="py-1">画質</th>
                  <th className="py-1 text-right">番号</th>
                  <th className="py-1">結果</th>
                  <th className="py-1">作り方</th>
                  <th className="py-1">透かし</th>
                  <th className="py-1 text-right">サイズ</th>
                  <th className="py-1 text-right">時間</th>
                </tr>
              </thead>
              <tbody>
                {fetches.map((fetch, i) => (
                  <tr
                    key={first + i}
                    className="border-b border-neutral-200 dark:border-neutral-800"
                  >
                    <td className="py-0.5 font-mono">
                      {TIME.format(fetch.createdAt)}
                    </td>
                    <td className="py-0.5">
                      {fetch.quality === null ? "—" : `${fetch.quality}p`}
                    </td>
                    <td className="py-0.5 text-right">
                      {fetch.pieceIndex ?? "—"}
                    </td>
                    <td
                      className={
                        fetch.status === 200
                          ? "py-0.5"
                          : "py-0.5 text-red-700 dark:text-red-400"
                      }
                    >
                      {fetch.status}{" "}
                      {fetch.reason
                        ? (FETCH_REASON_TEXT[fetch.reason] ?? fetch.reason)
                        : (FETCH_STATUS_TEXT[fetch.status] ?? "")}
                    </td>
                    <td className="py-0.5">
                      {fetch.status !== 200
                        ? "—"
                        : `${fetch.cacheHit ? "キャッシュ" : "変換"}・${
                            fetch.mode === "fast" ? "高速" : "通常"
                          }`}
                    </td>
                    <td className="py-0.5 font-mono">
                      {fetch.watermarkCode ?? "—"}
                    </td>
                    <td className="py-0.5 text-right">
                      {fetch.bytes === null ? "—" : formatSize(fetch.bytes)}
                    </td>
                    <td className="py-0.5 text-right">
                      {fetch.tookMs === null ? "—" : `${fetch.tookMs} ms`}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {pager}
      </div>
    </section>
  );
}
