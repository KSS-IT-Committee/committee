import { and, desc, eq, isNull } from "drizzle-orm";
import type { Metadata } from "next";
import Link from "next/link";

import { ForensicUpload } from "@/components/admin/ForensicUpload";
import { forensicJobs, videos } from "@/db/schema";
import { uploaderOrNotFound } from "@/lib/access";
import { formatSize } from "@/lib/admin-input";
import { type ForensicResult, VERDICT_TEXT } from "@/lib/forensic-result";
import { FORENSIC_MAX_BYTES } from "@/lib/forensic-rules";
import { formatDateTime } from "@/lib/format";
import { storageState } from "@/lib/storage";
import { videoDb } from "@/lib/video-db";

export const metadata: Metadata = {
  title: "流出の確認 | 映像配信委員会 動画共有",
};

const STATUS_TEXT: Record<string, string> = {
  uploading: "送信中",
  queued: "順番待ち",
  running: "調査中",
  failed: "失敗",
};

/** Send a leaked copy to find whose playback it came from; past checks. */
export default async function ForensicPage() {
  await uploaderOrNotFound();
  const storage = storageState();
  const [readyVideos, checks] = await Promise.all([
    videoDb
      .select({ id: videos.id, title: videos.title })
      .from(videos)
      .where(and(eq(videos.status, "ready"), isNull(videos.sourceVideoId)))
      .orderBy(desc(videos.createdAt)),
    videoDb
      .select({
        id: forensicJobs.id,
        fileName: forensicJobs.fileName,
        requestedBy: forensicJobs.requestedBy,
        uploadBytes: forensicJobs.uploadBytes,
        status: forensicJobs.status,
        result: forensicJobs.result,
        createdAt: forensicJobs.createdAt,
      })
      .from(forensicJobs)
      .orderBy(desc(forensicJobs.createdAt))
      .limit(100),
  ]);

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">流出の確認</h1>
        <p className="max-w-2xl text-sm text-neutral-500">
          ネットに出回った動画ファイルを送ると、見えない透かしを読み取り、どの視聴（誰の再生）から出たものかを調べます。
          画面録画や再エンコード、縮小、切り抜き、文字の塗りつぶしに耐えます。スマホでの撮影は条件次第です。
          視聴記録は30日で消えるため、それより前の視聴は特定できません。送ったファイルは調べ終わると削除されます。
        </p>
      </div>
      {storage.enabled ? (
        <ForensicUpload videos={readyVideos} maxBytes={FORENSIC_MAX_BYTES} />
      ) : (
        <p className="text-amber-700 dark:text-amber-400">{storage.reason}</p>
      )}
      <div className="space-y-2">
        <h2 className="text-lg font-bold">これまでの確認（30日間）</h2>
        {checks.length === 0 ? (
          <p className="text-sm text-neutral-500">まだありません。</p>
        ) : (
          <table className="w-full text-left text-sm">
            <thead className="text-neutral-500">
              <tr>
                <th className="py-1 pr-4 font-normal">日時</th>
                <th className="py-1 pr-4 font-normal">ファイル</th>
                <th className="py-1 pr-4 font-normal">送った人</th>
                <th className="py-1 pr-4 font-normal">結果</th>
              </tr>
            </thead>
            <tbody>
              {checks.map((check) => {
                const result = check.result as ForensicResult | null;
                const top = result?.viewers[0];
                return (
                  <tr
                    key={check.id}
                    className="border-t border-neutral-200 dark:border-neutral-800"
                  >
                    <td className="py-1 pr-4 whitespace-nowrap">
                      <Link
                        href={`/admin/forensic/${check.id}`}
                        className="underline"
                      >
                        {formatDateTime(check.createdAt)}
                      </Link>
                    </td>
                    <td className="py-1 pr-4 break-all">
                      {check.fileName}{" "}
                      <span className="text-neutral-500">
                        {formatSize(check.uploadBytes)}
                      </span>
                    </td>
                    <td className="py-1 pr-4 font-mono">{check.requestedBy}</td>
                    <td className="py-1 pr-4">
                      {check.status === "done" && result
                        ? `${VERDICT_TEXT[result.verdict]}${
                            result.verdict === "match" && top
                              ? `: ${top.username}`
                              : ""
                          }`
                        : (STATUS_TEXT[check.status] ?? check.status)}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>
    </section>
  );
}
