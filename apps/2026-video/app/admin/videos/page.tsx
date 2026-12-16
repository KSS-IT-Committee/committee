import type { Metadata } from "next";
import Link from "next/link";

import { AlertNotice } from "@/components/admin/AlertNotice";
import { uploaderOrNotFound } from "@/lib/access";
import { listVideos } from "@/lib/admin-data";
import { formatSize } from "@/lib/admin-input";
import { formatTimecode } from "@/lib/clip";
import { formatDateTime, formatDuration, formatQualities } from "@/lib/format";
import { storageState } from "@/lib/storage";
import { VIDEO_STATUS_TEXT } from "@/lib/video-status";

export const metadata: Metadata = { title: "動画 | 映像配信委員会 動画共有" };

export default async function VideosPage() {
  await uploaderOrNotFound();
  const videoList = await listVideos();
  const storage = storageState();

  return (
    <section className="space-y-6">
      <AlertNotice />
      <div className="flex flex-wrap items-end justify-between gap-2">
        <div>
          <h1 className="text-2xl font-bold">動画</h1>
          <p className="text-sm text-neutral-500">
            アップロードされた動画は変換されてから見られるようになります。
          </p>
        </div>
        {storage.enabled ? (
          <Link
            href="/admin/videos/new"
            className="rounded border border-neutral-400 px-3 py-1 text-sm"
          >
            新しい動画をアップロード
          </Link>
        ) : (
          <p className="text-sm text-amber-700 dark:text-amber-400">
            {storage.reason}
          </p>
        )}
      </div>

      {videoList.length === 0 ? (
        <p>動画はまだありません。</p>
      ) : (
        <table className="w-full text-left text-sm [&_td]:pr-3 [&_th]:pr-3">
          <thead>
            <tr className="border-b border-neutral-300 dark:border-neutral-700">
              <th className="py-1">題名</th>
              <th className="py-1">状態</th>
              <th className="py-1">ラベル</th>
              <th className="py-1 text-right">長さ</th>
              <th className="py-1 text-right">サイズ</th>
              <th className="py-1">アップロードした人</th>
              <th className="py-1">日時</th>
            </tr>
          </thead>
          <tbody>
            {videoList.map((video) => {
              const clip = video.sourceVideoId !== null;
              return (
                <tr
                  key={video.id}
                  className="border-b border-neutral-200 dark:border-neutral-800"
                >
                  <td className={clip ? "py-1 pl-6" : "py-1"}>
                    {clip && <span className="mr-1 text-neutral-500">↳</span>}
                    <Link
                      href={`/admin/videos/${video.id}`}
                      className="underline"
                    >
                      {video.title}
                    </Link>
                  </td>
                  <td className="py-1">
                    {clip ? (
                      <span className="text-neutral-500">
                        切り出し{" "}
                        <span className="font-mono">
                          {formatTimecode(video.clipStartSeconds ?? 0)}–
                          {formatTimecode(video.clipEndSeconds ?? 0)}
                        </span>
                      </span>
                    ) : (
                      VIDEO_STATUS_TEXT[video.status]
                    )}
                    {video.status === "uploading" &&
                      `（${Math.floor((video.receivedBytes / video.uploadBytes) * 100)}%）`}
                    {!clip &&
                      video.status === "ready" &&
                      video.qualities.length > 0 && (
                        <span className="text-neutral-500">
                          {" "}
                          （{formatQualities(video.qualities)}）
                        </span>
                      )}
                    {video.status === "failed" && video.error && (
                      <span className="line-clamp-2 block text-xs break-all text-red-700 dark:text-red-400">
                        {video.error}
                      </span>
                    )}
                  </td>
                  <td className="py-1">
                    {video.labels.length === 0
                      ? "—"
                      : video.labels.map((label) => label.name).join("、")}
                  </td>
                  <td className="py-1 text-right">
                    {video.durationSeconds === null
                      ? "—"
                      : formatDuration(video.durationSeconds)}
                  </td>
                  <td className="py-1 text-right">
                    {clip
                      ? "—"
                      : formatSize(
                          video.status === "ready"
                            ? video.storedBytes
                            : video.uploadBytes,
                        )}
                  </td>
                  <td className="py-1 font-mono">{video.uploadedBy}</td>
                  <td className="py-1">{formatDateTime(video.createdAt)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </section>
  );
}
