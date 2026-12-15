import type { Metadata } from "next";
import Link from "next/link";

import { UploadForm } from "@/components/admin/UploadForm";
import { uploaderOrNotFound } from "@/lib/access";
import { allLabels } from "@/lib/admin-data";
import { formatGib } from "@/lib/admin-input";
import { storageState } from "@/lib/storage";
import { PENDING_UPLOAD_BUDGET_BYTES } from "@/lib/upload-rules";

export const metadata: Metadata = {
  title: "動画をアップロード | 映像配信委員会 動画共有",
};

export default async function NewVideoPage() {
  await uploaderOrNotFound();
  const storage = storageState();
  const labelList = await allLabels();

  return (
    <section className="space-y-6">
      <div>
        <Link href="/admin/videos" className="text-sm underline">
          ← 動画一覧
        </Link>
        <h1 className="text-2xl font-bold">動画をアップロード</h1>
        <p className="text-sm text-neutral-500">
          1本 {formatGib(PENDING_UPLOAD_BUDGET_BYTES)}{" "}
          まで。変換が終わると元のファイルは削除され、変換後のサイズがあなたの容量に数えられます。
        </p>
      </div>
      {storage.enabled ? (
        <UploadForm labels={labelList} />
      ) : (
        <p className="text-amber-700 dark:text-amber-400">{storage.reason}</p>
      )}
    </section>
  );
}
