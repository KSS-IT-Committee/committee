import { getLoginBaseUrl } from "@kss/shared/session-cookie";
import Link from "next/link";

import { AlertNotice } from "@/components/admin/AlertNotice";
import { BlockedNotice } from "@/components/BlockedNotice";
import { LoginLink } from "@/components/LoginLink";
import { getViewer } from "@/lib/access";
import { activeBlock, openAlertCounts } from "@/lib/blocks";
import { formatDuration } from "@/lib/format";
import { listWatchable } from "@/lib/playback";

export default async function Home() {
  const viewer = await getViewer();

  if (!viewer) {
    return (
      <section className="space-y-4">
        <h1 className="text-2xl font-bold">映像配信委員会 動画共有</h1>
        <p>動画を見るにはログインしてください。</p>
        <LoginLink loginBaseUrl={getLoginBaseUrl()} />
      </section>
    );
  }

  const [videoList, block, alertCounts] = await Promise.all([
    listWatchable(viewer.username),
    activeBlock(viewer.username),
    viewer.isUploader ? openAlertCounts() : null,
  ]);

  return (
    <section className="space-y-4">
      <h1 className="text-2xl font-bold">映像配信委員会 動画共有</h1>
      <p>
        <span className="font-mono">{viewer.username}</span> としてログイン中
        {viewer.isUploader && "（アップローダー）"}
      </p>
      {block && <BlockedNotice />}
      {viewer.isUploader && (
        <nav className="flex flex-wrap gap-4">
          <Link href="/admin/videos" className="underline">
            動画の管理
          </Link>
          <Link href="/admin/playbacks" className="underline">
            視聴記録
          </Link>
          <Link href="/admin/labels" className="underline">
            ラベルの管理
          </Link>
          <Link href="/admin/uploaders" className="underline">
            アップローダーの管理
          </Link>
          <Link href="/admin/warnings" className="underline">
            警告
            {alertCounts &&
              alertCounts.open > 0 &&
              `（未対応 ${alertCounts.open}）`}
          </Link>
        </nav>
      )}
      {viewer.isUploader && <AlertNotice />}
      {videoList.length > 0 ? (
        <div className="space-y-2">
          <h2 className="font-semibold">見られる動画</h2>
          <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
            {videoList.map((video) => (
              <li key={video.id} className="flex items-baseline gap-3 py-2">
                <Link href={`/watch/${video.id}`} className="underline">
                  {video.title}
                </Link>
                {video.durationSeconds !== null && (
                  <span className="text-sm text-neutral-500">
                    {formatDuration(video.durationSeconds)}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : (
        <p>
          {viewer.isUploader
            ? "変換済みの動画はまだありません。"
            : "閲覧できる動画はまだありません。必要な場合はアップローダーに連絡してください。"}
        </p>
      )}
      {viewer.labels.length > 0 && (
        <p className="text-sm text-neutral-500">
          あなたのラベル: {viewer.labels.map((label) => label.name).join("、")}
        </p>
      )}
    </section>
  );
}
