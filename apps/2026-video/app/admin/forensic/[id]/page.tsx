import { eq } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  DeleteForensicButton,
  ForensicWatch,
} from "@/components/admin/ForensicWatch";
import { forensicJobs, videos } from "@/db/schema";
import { uploaderOrNotFound } from "@/lib/access";
import { isUuid } from "@/lib/admin-data";
import { formatSize } from "@/lib/admin-input";
import {
  chanceText,
  clock,
  type ForensicResult,
  placementText,
  rangeText,
  VERDICT_TEXT,
} from "@/lib/forensic-result";
import { formatDateTime } from "@/lib/format";
import { videoDb } from "@/lib/video-db";

export const metadata: Metadata = {
  title: "流出の確認 | 映像配信委員会 動画共有",
};

const VERDICT_CLASS: Record<ForensicResult["verdict"], string> = {
  match: "text-red-700 dark:text-red-400",
  possible: "text-amber-700 dark:text-amber-400",
  none: "text-neutral-600 dark:text-neutral-400",
  "other-code": "text-amber-700 dark:text-amber-400",
};

/** One leak check: what was sent, and what the worker found. */
export default async function ForensicCheckPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await uploaderOrNotFound();
  const { id } = await params;
  if (!isUuid(id)) notFound();
  const [check] = await videoDb
    .select({
      id: forensicJobs.id,
      fileName: forensicJobs.fileName,
      requestedBy: forensicJobs.requestedBy,
      uploadBytes: forensicJobs.uploadBytes,
      receivedBytes: forensicJobs.receivedBytes,
      status: forensicJobs.status,
      stage: forensicJobs.stage,
      result: forensicJobs.result,
      error: forensicJobs.error,
      createdAt: forensicJobs.createdAt,
      finishedAt: forensicJobs.finishedAt,
      videoTitle: videos.title,
    })
    .from(forensicJobs)
    .leftJoin(videos, eq(videos.id, forensicJobs.videoId))
    .where(eq(forensicJobs.id, id))
    .limit(1);
  if (!check) notFound();
  const result =
    check.status === "done" ? (check.result as ForensicResult | null) : null;

  return (
    <section className="space-y-6">
      <div>
        <Link href="/admin/forensic" className="text-sm underline">
          ← 流出の確認
        </Link>
        <h1 className="text-2xl font-bold break-all">{check.fileName}</h1>
        <p className="text-sm text-neutral-500">
          {formatSize(check.uploadBytes)}・{formatDateTime(check.createdAt)} に{" "}
          <span className="font-mono">{check.requestedBy}</span> が送信
          {check.videoTitle && `・指定した動画: ${check.videoTitle}`}
        </p>
      </div>

      {check.status === "uploading" && (
        <p>
          送信が終わっていません（
          {Math.floor((check.receivedBytes / check.uploadBytes) * 100)}%）。
          1日たつと削除されます。
        </p>
      )}
      <ForensicWatch id={check.id} status={check.status} stage={check.stage} />
      {check.status === "failed" && (
        <p className="text-red-600 dark:text-red-400">
          調べられませんでした: {check.error ?? "不明なエラー"}
        </p>
      )}

      {result && <ResultView result={result} />}

      {check.status !== "running" && <DeleteForensicButton id={check.id} />}
    </section>
  );
}

function ResultView({ result }: { result: ForensicResult }) {
  const top = result.viewers[0];
  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <p className={`text-xl font-bold ${VERDICT_CLASS[result.verdict]}`}>
          {VERDICT_TEXT[result.verdict]}
          {result.verdict === "match" && top && (
            <>
              : <span className="font-mono">{top.username}</span>
            </>
          )}
        </p>
        {top && result.verdict !== "none" && (
          <p className="text-sm">
            印のないコピーや他人のコピーが偶然ここまで合う確率{" "}
            {chanceText(top.falseMatch)}（候補 {result.candidates}{" "}
            件すべてを考慮した上限）・模様の一致{" "}
            {Math.round(top.agreement * 100)}%
            {top.footageSeconds !== null &&
              `・特定に必要だった長さ 約${Math.ceil(top.footageSeconds)}秒`}
          </p>
        )}
        {result.verdict === "possible" && (
          <p className="text-sm text-neutral-500">
            手がかりはありますが、確定には足りません。もっと長い・質の良いファイルがあれば送ってください。
          </p>
        )}
      </div>

      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-neutral-500">動画</dt>
        <dd>
          {result.video ? (
            <>
              <Link
                href={`/admin/videos/${result.video.id}`}
                className="underline"
              >
                {result.video.title}
              </Link>{" "}
              {rangeText(result.video.from, result.video.to)
                ? ` の ${rangeText(result.video.from, result.video.to)}（ファイルの ${rangeText(result.video.leakFrom, result.video.leakTo)}）`
                : "（どの部分かは測れませんでした）"}
            </>
          ) : (
            `特定できません（${result.videosTried} 本と照合）`
          )}
        </dd>
        {result.video && placementText(result.video.placement) && (
          <>
            <dt className="text-neutral-500">特定の方法</dt>
            <dd>{placementText(result.video.placement)}</dd>
          </>
        )}
        {result.video && (result.video.lookalikes?.length ?? 0) > 0 && (
          <>
            <dt className="text-neutral-500">同じ映像</dt>
            <dd>
              {result.video.lookalikes!.map((l) => (
                <span key={`${l.id}-${l.from}`} className="mr-3">
                  <Link href={`/admin/videos/${l.id}`} className="underline">
                    {l.title}
                  </Link>{" "}
                  ({clock(l.from)}〜{clock(l.to)})
                </span>
              ))}
            </dd>
          </>
        )}
        {result.video && result.video.clips.length > 0 && (
          <>
            <dt className="text-neutral-500">含む切り出し</dt>
            <dd>
              {result.video.clips.map((clip) => (
                <span key={clip.id} className="mr-3">
                  <Link href={`/admin/videos/${clip.id}`} className="underline">
                    {clip.title}
                  </Link>{" "}
                  ({clock(clip.start)}〜{clock(clip.end)})
                </span>
              ))}
            </dd>
          </>
        )}
        <dt className="text-neutral-500">ファイル</dt>
        <dd>
          {result.leak.width}×{result.leak.height}・
          {clock(result.leak.durationSeconds)}
          {result.geometry &&
            `・映像の大きさ 横${Math.round(result.geometry.scaleX * 100)}% 縦${Math.round(result.geometry.scaleY * 100)}%`}
          {result.geometry?.tilted && "（斜め: 画面を撮影したもの）"}
        </dd>
        <dt className="text-neutral-500">測定</dt>
        <dd>
          {result.pieces} 区間・{result.frames} フレーム
        </dd>
        <dt className="text-neutral-500">直接読み取り</dt>
        <dd>
          {result.blind.code ? (
            <>
              <span className="font-mono">{result.blind.code}</span>
              {result.blind.playback ? (
                <>
                  {" "}
                  →{" "}
                  <Link
                    href={`/admin/playbacks/${result.blind.playback.id}`}
                    className="underline"
                  >
                    <span className="font-mono">
                      {result.blind.playback.username}
                    </span>{" "}
                    の再生（
                    {formatDateTime(new Date(result.blind.playback.createdAt))}
                    ）
                  </Link>
                </>
              ) : (
                "（記録にない、または消えた再生）"
              )}
            </>
          ) : (
            <span className="text-neutral-500">
              読めません（同じ再生の部分が約48秒必要）
            </span>
          )}
        </dd>
      </dl>

      {result.viewers.length > 0 && (
        <div className="space-y-1">
          <h2 className="text-lg font-bold">視聴者ごと</h2>
          <table className="w-full text-left text-sm">
            <thead className="text-neutral-500">
              <tr>
                <th className="py-1 pr-4 font-normal">ログインID</th>
                <th className="py-1 pr-4 font-normal">偶然の一致（上限）</th>
                <th className="py-1 pr-4 font-normal">一致</th>
                <th className="py-1 pr-4 font-normal">必要な長さ</th>
                <th className="py-1 pr-4 font-normal">この部分のコード</th>
              </tr>
            </thead>
            <tbody>
              {result.viewers.map((v) => (
                <tr
                  key={v.username}
                  className="border-t border-neutral-200 dark:border-neutral-800"
                >
                  <td className="py-1 pr-4 font-mono">{v.username}</td>
                  <td className="py-1 pr-4">{chanceText(v.falseMatch)}</td>
                  <td className="py-1 pr-4">
                    {Math.round(v.agreement * 100)}%
                  </td>
                  <td className="py-1 pr-4">
                    {v.footageSeconds !== null
                      ? `${Math.ceil(v.footageSeconds)}秒`
                      : "—"}
                  </td>
                  <td className="py-1 pr-4 font-mono">
                    {v.codes.join(", ") || "—"}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {result.playbacks.length > 0 && (
        <div className="space-y-1">
          <h2 className="text-lg font-bold">再生ごと</h2>
          <p className="text-sm text-neutral-500">
            キャッシュされた区間は前の再生のコードのままなので、1人の流出に複数の再生が混ざることがあります。
          </p>
          <table className="w-full text-left text-sm">
            <thead className="text-neutral-500">
              <tr>
                <th className="py-1 pr-4 font-normal">日時</th>
                <th className="py-1 pr-4 font-normal">ログインID</th>
                <th className="py-1 pr-4 font-normal">コード</th>
                <th className="py-1 pr-4 font-normal">再生したもの</th>
                <th className="py-1 pr-4 font-normal">偶然の一致（上限）</th>
                <th className="py-1 pr-4 font-normal">一致</th>
              </tr>
            </thead>
            <tbody>
              {result.playbacks.map((p) => (
                <tr
                  key={p.id}
                  className="border-t border-neutral-200 dark:border-neutral-800"
                >
                  <td className="py-1 pr-4 whitespace-nowrap">
                    <Link
                      href={`/admin/playbacks/${p.id}`}
                      className="underline"
                    >
                      {formatDateTime(new Date(p.createdAt))}
                    </Link>
                  </td>
                  <td className="py-1 pr-4 font-mono">{p.username}</td>
                  <td className="py-1 pr-4 font-mono">{p.code}</td>
                  <td className="py-1 pr-4">
                    {p.title ?? "—"}
                    {p.clip &&
                      ` (${clock(p.clip.start)}〜${clock(p.clip.end)})`}
                  </td>
                  <td className="py-1 pr-4">{chanceText(p.falseMatch)}</td>
                  <td className="py-1 pr-4">
                    {Math.round(p.agreement * 100)}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {result.notes.length > 0 && (
        <ul className="list-disc pl-5 text-sm text-neutral-600 dark:text-neutral-400">
          {result.notes.map((note) => (
            <li key={note}>{note}</li>
          ))}
        </ul>
      )}
    </div>
  );
}
