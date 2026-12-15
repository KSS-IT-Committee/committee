import type { Metadata } from "next";
import Link from "next/link";

import { PlaybackTable } from "@/components/admin/PlaybackTable";
import { uploaderOrNotFound } from "@/lib/access";
import { getVideo } from "@/lib/admin-data";
import {
  cleanCode,
  listPlaybackRecords,
  RECORDS_PER_PAGE,
} from "@/lib/playback-records";

export const metadata: Metadata = {
  title: "視聴記録 | 映像配信委員会 動画共有",
};

const INPUT = "rounded border border-neutral-400 bg-transparent px-2 py-1";

type Search = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) =>
  (Array.isArray(value) ? value[0] : value)?.trim() || null;

/**
 * Every playback of the last 30 days, newest first (docs/design.md "Logs").
 * The main use: read the code off a leaked copy's watermark and find the
 * playback. Filters: code, viewer, video (with its clips).
 */
export default async function PlaybacksPage({
  searchParams,
}: {
  searchParams: Promise<Search>;
}) {
  await uploaderOrNotFound();
  const search = await searchParams;
  const code = one(search.code);
  const username = one(search.user);
  const videoId = one(search.video);
  const page = Math.max(1, Math.min(10_000, Number(one(search.page)) || 1));

  const [{ records, more }, video] = await Promise.all([
    listPlaybackRecords({ code, username, videoId }, page),
    videoId ? getVideo(videoId) : Promise.resolve(null),
  ]);
  const query = (p: number) => {
    const params = new URLSearchParams();
    if (code) params.set("code", code);
    if (username) params.set("user", username);
    if (videoId) params.set("video", videoId);
    if (p > 1) params.set("page", String(p));
    const text = params.toString();
    return text ? `/admin/playbacks?${text}` : "/admin/playbacks";
  };

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">視聴記録</h1>
        <p className="text-sm text-neutral-500">
          直近30日の再生です（動画を削除しても残ります）。流出した映像の透かしに出ているコードで検索できます。
        </p>
      </div>

      <form method="get" className="flex flex-wrap items-end gap-3 text-sm">
        <label className="flex flex-col gap-1">
          透かしのコード
          <input
            name="code"
            defaultValue={code ?? ""}
            placeholder="例: 1PAFH4"
            maxLength={12}
            autoCapitalize="characters"
            className={`${INPUT} w-32 font-mono`}
          />
        </label>
        <label className="flex flex-col gap-1">
          視聴者のログインID
          <input
            name="user"
            defaultValue={username ?? ""}
            maxLength={32}
            className={`${INPUT} w-40 font-mono`}
          />
        </label>
        {videoId && <input type="hidden" name="video" value={videoId} />}
        <button
          type="submit"
          className="cursor-pointer rounded border border-neutral-400 px-3 py-1"
        >
          検索
        </button>
        {(code || username || videoId) && (
          <Link href="/admin/playbacks" className="underline">
            条件を消す
          </Link>
        )}
      </form>

      {code && !cleanCode(code) && (
        <p className="text-sm text-amber-700 dark:text-amber-400">
          コードは英数字（最大8文字）です。
        </p>
      )}
      {videoId && (
        <p className="text-sm">
          動画で絞り込み中:{" "}
          {video ? (
            <Link href={`/admin/videos/${video.id}`} className="underline">
              {video.title}
            </Link>
          ) : (
            "（削除済みの動画）"
          )}
          （その切り出しの再生も含みます）
        </p>
      )}

      {records.length === 0 ? (
        <p>該当する再生はありません。</p>
      ) : (
        <PlaybackTable records={records} />
      )}

      {(page > 1 || more) && (
        <nav className="flex gap-4 text-sm">
          {page > 1 && (
            <Link href={query(page - 1)} className="underline">
              ← 新しい{RECORDS_PER_PAGE}件
            </Link>
          )}
          <span className="text-neutral-500">{page} ページ目</span>
          {more && (
            <Link href={query(page + 1)} className="underline">
              古い{RECORDS_PER_PAGE}件 →
            </Link>
          )}
        </nav>
      )}
    </section>
  );
}
