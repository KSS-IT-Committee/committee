import { getLoginBaseUrl } from "@kss/shared/session-cookie";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { BlockedNotice } from "@/components/BlockedNotice";
import { LoginLink } from "@/components/LoginLink";
import { Player } from "@/components/player/Player";
import { getViewer } from "@/lib/access";
import { activeBlock } from "@/lib/blocks";
import { formatDuration } from "@/lib/format";
import { playableVideo, playbackSetup } from "@/lib/playback";

export const metadata: Metadata = {
  title: "動画を見る | 映像配信委員会 動画共有",
};

export default async function WatchPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const viewer = await getViewer();
  if (!viewer) {
    return (
      <section className="space-y-4">
        <p>動画を見るにはログインしてください。</p>
        <LoginLink loginBaseUrl={getLoginBaseUrl()} />
      </section>
    );
  }
  // Videos the viewer may not watch don't exist for them.
  const video = await playableVideo(viewer.username, (await params).id);
  if (!video) notFound();
  const setup = playbackSetup();
  // A blocked viewer sees why instead of a player that can't start.
  const block = await activeBlock(viewer.username);

  return (
    <section className="space-y-4">
      <Link href="/" className="text-sm underline">
        ← 動画一覧
      </Link>
      <h1 className="text-2xl font-bold">{video.title}</h1>
      {block ? (
        <BlockedNotice />
      ) : setup.enabled ? (
        <Player videoId={video.id} />
      ) : (
        <p className="text-amber-700 dark:text-amber-400">{setup.reason}</p>
      )}
      <p className="text-sm text-neutral-500">
        {video.durationSeconds !== null &&
          `長さ ${formatDuration(video.durationSeconds)}・`}
        映像にはあなたのログインIDが入っています。録画や保存、他の人への共有はしないでください。
      </p>
    </section>
  );
}
