import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { deleteVideo, updateVideo } from "@/app/admin/videos/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { Player } from "@/components/player/Player";
import { uploaderOrNotFound } from "@/lib/access";
import { allLabels, getVideo } from "@/lib/admin-data";
import { formatSize } from "@/lib/admin-input";
import { formatDateTime, formatDuration, formatQualities } from "@/lib/format";
import { playbackSetup } from "@/lib/playback";
import { MAX_TITLE_LENGTH } from "@/lib/upload-rules";
import { VIDEO_STATUS_TEXT } from "@/lib/video-status";

export const metadata: Metadata = {
  title: "動画の編集 | 映像配信委員会 動画共有",
};

export default async function VideoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await uploaderOrNotFound();
  const video = await getVideo((await params).id);
  if (!video) notFound();
  const labelList = await allLabels();
  const held = new Set(video.labels.map((label) => label.id));
  const setup = playbackSetup();

  return (
    <section className="space-y-8">
      <div>
        <Link href="/admin/videos" className="text-sm underline">
          ← 動画一覧
        </Link>
        <h1 className="text-2xl font-bold">{video.title}</h1>
      </div>

      {video.status === "ready" && (
        <div className="max-w-3xl space-y-2">
          <h2 className="font-semibold">プレビュー</h2>
          {setup.enabled ? (
            <Player videoId={video.id} />
          ) : (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              {setup.reason}
            </p>
          )}
          <p className="text-xs text-neutral-500">
            視聴者と同じ再生です（あなたのログインIDが入り、記録も残ります）。
          </p>
        </div>
      )}

      <dl className="grid max-w-xl grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-neutral-500">状態</dt>
        <dd>
          {VIDEO_STATUS_TEXT[video.status]}
          {video.status === "uploading" &&
            `（${formatSize(video.receivedBytes)} / ${formatSize(video.uploadBytes)}）`}
        </dd>
        {video.status === "failed" && video.error && (
          <>
            <dt className="text-neutral-500">失敗の理由</dt>
            <dd className="break-all text-red-700 dark:text-red-400">
              {video.error}
            </dd>
          </>
        )}
        <dt className="text-neutral-500">元のファイル</dt>
        <dd className="break-all">
          {video.originalName}（{formatSize(video.uploadBytes)}）
        </dd>
        {video.status === "ready" && (
          <>
            <dt className="text-neutral-500">長さ</dt>
            <dd>
              {video.durationSeconds === null
                ? "—"
                : formatDuration(video.durationSeconds)}
            </dd>
            <dt className="text-neutral-500">画質</dt>
            <dd>{formatQualities(video.qualities)}</dd>
            <dt className="text-neutral-500">変換後</dt>
            <dd>{formatSize(video.storedBytes)}</dd>
          </>
        )}
        <dt className="text-neutral-500">アップロードした人</dt>
        <dd className="font-mono">{video.uploadedBy}</dd>
        <dt className="text-neutral-500">日時</dt>
        <dd>{formatDateTime(video.createdAt)}</dd>
      </dl>

      <div className="space-y-2">
        <h2 className="font-semibold">題名と見られるラベル</h2>
        <ActionForm
          action={updateVideo}
          submitLabel="保存"
          className="max-w-xl"
        >
          <div className="w-full space-y-3">
            <input type="hidden" name="id" value={video.id} />
            <input
              name="title"
              required
              maxLength={MAX_TITLE_LENGTH}
              defaultValue={video.title}
              aria-label="題名"
              className="w-full rounded border border-neutral-400 bg-transparent px-2 py-1"
            />
            {labelList.length === 0 ? (
              <p className="text-sm text-neutral-500">
                ラベルがまだありません。
              </p>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                {labelList.map((label) => (
                  <label key={label.id} className="flex items-center gap-1">
                    <input
                      type="checkbox"
                      name="labelIds"
                      value={label.id}
                      defaultChecked={held.has(label.id)}
                    />
                    {label.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        </ActionForm>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">動画を削除</h2>
        <p className="text-sm text-neutral-500">
          ファイルも消え、元に戻せません。
          {video.status === "uploading" &&
            "アップロード中の場合、送信も止まります。"}
        </p>
        <ActionForm
          action={deleteVideo}
          submitLabel="削除"
          confirmLabel="もう一度押すと削除"
          danger
        >
          <input type="hidden" name="id" value={video.id} />
        </ActionForm>
      </div>
    </section>
  );
}
