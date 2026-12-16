import Link from "next/link";

import { formatTimecode } from "@/lib/clip";
import { formatDateTime, formatDuration, formatQualities } from "@/lib/format";
import { END_REASON_TEXT, type PlaybackRecord } from "@/lib/playback-records";
import { deviceLabel } from "@/lib/user-agent";

/** How a playback stands: playing now, or why it ended. */
export function playbackState(record: PlaybackRecord): string {
  if (record.endReason) {
    return END_REASON_TEXT[record.endReason] ?? record.endReason;
  }
  if (record.endedAt) return END_REASON_TEXT.ended;
  // A playback silent for a minute is over even if nothing ended it.
  return record.live ? "再生中" : "終了（通信なし）";
}

/** Marks a viewer blocked now, linking to their warnings (step 6). */
export function BlockBadge({
  username,
  blocked,
}: {
  username: string;
  blocked: boolean;
}) {
  if (!blocked) return null;
  return (
    <Link
      href={`/admin/warnings?user=${encodeURIComponent(username)}`}
      className="ml-1 rounded bg-red-600 px-1 font-sans text-xs whitespace-nowrap text-white"
    >
      ブロック中
    </Link>
  );
}

/** What was played: title, 削除済み, and a clip's source and range. */
export function PlayedVideo({ record }: { record: PlaybackRecord }) {
  const title = record.title ?? "（題名不明）";
  return (
    <span>
      {record.videoId && !record.deleted ? (
        <Link href={`/admin/videos/${record.videoId}`} className="underline">
          {title}
        </Link>
      ) : record.playedVideoId ? (
        // Gone: its records are still found by its id.
        <Link
          href={`/admin/playbacks?video=${record.playedVideoId}`}
          className="underline decoration-dotted"
        >
          {title}
        </Link>
      ) : (
        title
      )}
      {record.deleted && (
        <span className="ml-1 text-xs text-red-700 dark:text-red-400">
          削除済み
        </span>
      )}
      {record.clipStart !== null && record.clipEnd !== null && (
        <span className="block text-xs text-neutral-500">
          切り出し: {record.sourceTitle ?? "（元の動画）"}{" "}
          {formatTimecode(record.clipStart)}–{formatTimecode(record.clipEnd)}
        </span>
      )}
    </span>
  );
}

/** Viewing records as a table (/admin/playbacks and 最近の視聴). */
export function PlaybackTable({
  records,
  showVideo = true,
}: {
  records: PlaybackRecord[];
  showVideo?: boolean;
}) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm [&_td]:pr-3 [&_td]:align-top [&_th]:pr-3">
        <thead>
          <tr className="border-b border-neutral-300 dark:border-neutral-700">
            <th className="py-1">開始</th>
            <th className="py-1">視聴者</th>
            <th className="py-1">コード</th>
            {showVideo && <th className="py-1">動画</th>}
            <th className="py-1">画質</th>
            <th className="py-1 text-right">送信 / 拒否</th>
            <th className="py-1 text-right">位置</th>
            <th className="py-1">状態</th>
            <th className="py-1">端末</th>
          </tr>
        </thead>
        <tbody>
          {records.map((record) => (
            <tr
              key={record.id}
              className="border-b border-neutral-200 dark:border-neutral-800"
            >
              <td className="py-1 whitespace-nowrap">
                <Link
                  href={`/admin/playbacks/${record.id}`}
                  className="underline"
                >
                  {formatDateTime(record.createdAt)}
                </Link>
              </td>
              <td className="py-1 font-mono">
                <Link
                  href={`/admin/playbacks?user=${encodeURIComponent(record.username)}`}
                  className="underline decoration-dotted"
                >
                  {record.username}
                </Link>
                <BlockBadge
                  username={record.username}
                  blocked={record.userBlocked}
                />
              </td>
              <td className="py-1 font-mono">{record.code}</td>
              {showVideo && (
                <td className="py-1">
                  <PlayedVideo record={record} />
                </td>
              )}
              <td className="py-1 whitespace-nowrap">
                {record.qualities.length > 0
                  ? formatQualities(record.qualities)
                  : "—"}
              </td>
              <td className="py-1 text-right whitespace-nowrap">
                {record.served} / {record.refused}
              </td>
              <td className="py-1 text-right">
                {record.positionSeconds === null
                  ? "—"
                  : formatDuration(record.positionSeconds)}
              </td>
              <td className="py-1 whitespace-nowrap">
                {playbackState(record)}
              </td>
              <td className="py-1 whitespace-nowrap">
                {deviceLabel(record.userAgent)}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
