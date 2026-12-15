import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  deleteVideo,
  updateClip,
  updateVideo,
} from "@/app/admin/videos/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { ClipStudio } from "@/components/admin/ClipStudio";
import { PlaybackTable } from "@/components/admin/PlaybackTable";
import { Player } from "@/components/player/Player";
import { uploaderOrNotFound } from "@/lib/access";
import {
  allLabels,
  getVideo,
  listClips,
  type VideoRow,
} from "@/lib/admin-data";
import { formatSize } from "@/lib/admin-input";
import { formatTimecode } from "@/lib/clip";
import { formatDateTime, formatDuration, formatQualities } from "@/lib/format";
import { playbackSetup } from "@/lib/playback";
import { listPlaybackRecords } from "@/lib/playback-records";
import { MAX_TITLE_LENGTH } from "@/lib/upload-rules";
import { VIDEO_STATUS_TEXT } from "@/lib/video-status";

export const metadata: Metadata = {
  title: "動画の編集 | 映像配信委員会 動画共有",
};

const INPUT = "rounded border border-neutral-400 bg-transparent px-2 py-1";
const RECENT = 10;

function LabelChecks({
  labels,
  held,
}: {
  labels: { id: number; name: string }[];
  held: Set<number>;
}) {
  if (labels.length === 0) {
    return <p className="text-sm text-neutral-500">ラベルがまだありません。</p>;
  }
  return (
    <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
      {labels.map((label) => (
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
  );
}

function clipRange(clip: VideoRow): string {
  return `${formatTimecode(clip.clipStartSeconds ?? 0)}–${formatTimecode(clip.clipEndSeconds ?? 0)}`;
}

export default async function VideoPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await uploaderOrNotFound();
  const video = await getVideo((await params).id);
  if (!video) notFound();
  const isClip = video.sourceVideoId !== null;
  const [labelList, clips, source, recent] = await Promise.all([
    allLabels(),
    isClip ? Promise.resolve([]) : listClips(video.id),
    isClip ? getVideo(video.sourceVideoId!) : Promise.resolve(null),
    listPlaybackRecords({ videoId: video.id }, 1, RECENT),
  ]);
  const held = new Set(video.labels.map((label) => label.id));
  const setup = playbackSetup();
  const canClip =
    !isClip && video.status === "ready" && video.durationSeconds !== null;

  return (
    <section className="space-y-8">
      <div>
        <Link href="/admin/videos" className="text-sm underline">
          ← 動画一覧
        </Link>
        <h1 className="text-2xl font-bold">
          {isClip && (
            <span className="mr-2 text-base font-normal text-neutral-500">
              切り出し
            </span>
          )}
          {video.title}
        </h1>
      </div>

      {video.status === "ready" && (
        <div className="max-w-3xl space-y-2">
          <h2 className="font-semibold">プレビュー</h2>
          <p className="text-xs text-neutral-500">
            視聴者と同じ再生です（あなたのログインIDが入り、記録も残ります）。
          </p>
          {!setup.enabled ? (
            <p className="text-sm text-amber-700 dark:text-amber-400">
              {setup.reason}
            </p>
          ) : canClip ? (
            <ClipStudio
              videoId={video.id}
              duration={video.durationSeconds!}
              labels={labelList}
              maxTitleLength={MAX_TITLE_LENGTH}
            />
          ) : (
            <Player videoId={video.id} />
          )}
        </div>
      )}

      {canClip && clips.length > 0 && (
        <div className="space-y-2">
          <h2 className="font-semibold">この動画の切り出し</h2>
          <table className="text-left text-sm [&_td]:pr-4 [&_th]:pr-4">
            <thead>
              <tr className="border-b border-neutral-300 dark:border-neutral-700">
                <th className="py-1">題名</th>
                <th className="py-1">範囲</th>
                <th className="py-1 text-right">長さ</th>
                <th className="py-1">ラベル</th>
              </tr>
            </thead>
            <tbody>
              {clips.map((clip) => (
                <tr
                  key={clip.id}
                  className="border-b border-neutral-200 dark:border-neutral-800"
                >
                  <td className="py-1">
                    <Link
                      href={`/admin/videos/${clip.id}`}
                      className="underline"
                    >
                      {clip.title}
                    </Link>
                  </td>
                  <td className="py-1 font-mono">{clipRange(clip)}</td>
                  <td className="py-1 text-right">
                    {formatDuration(clip.durationSeconds ?? 0)}
                  </td>
                  <td className="py-1">
                    {clip.labels.length === 0
                      ? "—"
                      : clip.labels.map((label) => label.name).join("、")}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <dl className="grid max-w-xl grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        {isClip ? (
          <>
            <dt className="text-neutral-500">元の動画</dt>
            <dd>
              {source ? (
                <Link href={`/admin/videos/${source.id}`} className="underline">
                  {source.title}
                </Link>
              ) : (
                "—"
              )}
            </dd>
            <dt className="text-neutral-500">範囲</dt>
            <dd className="font-mono">{clipRange(video)}</dd>
            <dt className="text-neutral-500">長さ</dt>
            <dd>{formatDuration(video.durationSeconds ?? 0)}</dd>
            <dt className="text-neutral-500">作った人</dt>
            <dd className="font-mono">{video.uploadedBy}</dd>
          </>
        ) : (
          <>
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
          </>
        )}
        <dt className="text-neutral-500">日時</dt>
        <dd>{formatDateTime(video.createdAt)}</dd>
      </dl>

      <div className="space-y-2">
        <h2 className="font-semibold">
          {isClip ? "題名・範囲・見られるラベル" : "題名と見られるラベル"}
        </h2>
        {isClip && (
          <p className="text-sm text-neutral-500">
            範囲を変えると、いま再生中の人は読み込み直しになります。範囲は
            {source && (
              <>
                {" "}
                <Link href={`/admin/videos/${source.id}`} className="underline">
                  元の動画
                </Link>{" "}
              </>
            )}
            のプレビューで確かめられます。
          </p>
        )}
        <ActionForm
          action={isClip ? updateClip : updateVideo}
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
              className={`${INPUT} w-full`}
            />
            {isClip && (
              <div className="flex flex-wrap items-center gap-3 text-sm">
                <label className="flex items-center gap-1">
                  開始
                  <input
                    name="start"
                    required
                    defaultValue={formatTimecode(video.clipStartSeconds ?? 0)}
                    aria-label="開始"
                    className={`${INPUT} w-24 font-mono`}
                  />
                </label>
                <label className="flex items-center gap-1">
                  終了
                  <input
                    name="end"
                    required
                    defaultValue={formatTimecode(video.clipEndSeconds ?? 0)}
                    aria-label="終了"
                    className={`${INPUT} w-24 font-mono`}
                  />
                </label>
              </div>
            )}
            <LabelChecks labels={labelList} held={held} />
          </div>
        </ActionForm>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">最近の視聴</h2>
        {recent.records.length === 0 ? (
          <p className="text-sm text-neutral-500">まだ再生されていません。</p>
        ) : (
          <PlaybackTable
            records={recent.records}

            // Shown when any row is of a clip (deleted ones included), so
            // each row says what was played.
            showVideo={recent.records.some(
              (record) => (record.playedVideoId ?? record.videoId) !== video.id,
            )}
          />
        )}
        <Link
          href={`/admin/playbacks?video=${video.id}`}
          className="text-sm underline"
        >
          {isClip
            ? "この切り出しの視聴記録をすべて見る"
            : "この動画（と切り出し）の視聴記録をすべて見る"}
        </Link>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">
          {isClip ? "切り出しを削除" : "動画を削除"}
        </h2>
        <p className="text-sm text-neutral-500">
          {isClip
            ? "元の動画は消えません。"
            : "ファイルも消え、元に戻せません。"}
          {video.status === "uploading" &&
            "アップロード中の場合、送信も止まります。"}
          {clips.length > 0 && (
            <strong className="text-red-700 dark:text-red-400">
              この動画の切り出し {clips.length} 本も一緒に消えます。
            </strong>
          )}
          視聴記録は30日間残ります。
        </p>
        <ActionForm
          action={deleteVideo}
          submitLabel="削除"
          confirmLabel={
            clips.length > 0
              ? `もう一度押すと切り出し ${clips.length} 本ごと削除`
              : "もう一度押すと削除"
          }
          danger
        >
          <input type="hidden" name="id" value={video.id} />
        </ActionForm>
      </div>
    </section>
  );
}
