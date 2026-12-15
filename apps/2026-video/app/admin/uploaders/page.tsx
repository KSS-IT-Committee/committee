import type { Metadata } from "next";

import {
  addUploader,
  removeUploader,
  updateUploaderQuota,
} from "@/app/admin/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { uploaderOrNotFound } from "@/lib/access";
import { listUploaders } from "@/lib/admin-data";
import {
  formatGib,
  formatSize,
  GIB,
  MAX_QUOTA_GIB,
  MAX_USERNAME_LENGTH,
  VIDEO_STORAGE_BUDGET_BYTES,
} from "@/lib/admin-input";
import { formatDateTime } from "@/lib/format";

export const metadata: Metadata = {
  title: "アップローダー | 映像配信委員会 動画共有",
};

const DEFAULT_NEW_QUOTA_GIB = 10;

const INPUT = "rounded border border-neutral-400 bg-transparent px-2 py-1";

export default async function UploadersPage() {
  const viewer = await uploaderOrNotFound();
  const uploaderList = await listUploaders();
  const total = uploaderList.reduce((sum, u) => sum + u.quotaBytes, 0);
  const over = total > VIDEO_STORAGE_BUDGET_BYTES;
  const percent = Math.min(100, (total / VIDEO_STORAGE_BUDGET_BYTES) * 100);
  const onlyOne = uploaderList.length <= 1;

  return (
    <section className="space-y-8">
      <div>
        <h1 className="text-2xl font-bold">アップローダー</h1>
        <p className="text-sm text-neutral-500">
          アップローダーは動画のアップロード・削除、ラベルとアップローダーの管理ができます。容量は変換後の動画の合計サイズの上限です。
        </p>
      </div>

      <div className="max-w-xl space-y-1">
        <p className="text-sm">
          容量の合計: <span className="font-semibold">{formatGib(total)}</span>{" "}
          / {formatGib(VIDEO_STORAGE_BUDGET_BYTES)}（サーバーの動画用の枠）
        </p>
        <div
          className="h-2 w-full overflow-hidden rounded bg-neutral-200 dark:bg-neutral-800"
          role="meter"
          aria-label="容量の合計"
          aria-valuemin={0}
          aria-valuemax={VIDEO_STORAGE_BUDGET_BYTES}
          aria-valuenow={total}
        >
          <div
            className={`h-full ${over ? "bg-red-600" : "bg-green-600"}`}
            style={{ width: `${percent}%` }}
          />
        </div>
        {over && (
          <p className="text-sm text-red-600 dark:text-red-400">
            合計が枠を超えています。全員が上限まで使うとディスクが足りなくなるので、誰かの容量を減らしてください。
          </p>
        )}
      </div>

      <table className="w-full max-w-3xl text-left text-sm [&_td]:pr-3 [&_th]:pr-3">
        <thead>
          <tr className="border-b border-neutral-300 dark:border-neutral-700">
            <th className="py-1">ユーザー名</th>
            <th className="py-1">容量（GiB）</th>
            <th className="py-1 text-right">使用中</th>
            <th className="py-1">追加した人</th>
            <th className="py-1">追加日時</th>
            <th className="py-1" />
          </tr>
        </thead>
        <tbody>
          {uploaderList.map((uploader) => {
            const isSelf = uploader.username === viewer.username;
            return (
              <tr
                key={uploader.username}
                className="border-b border-neutral-200 align-top dark:border-neutral-800"
              >
                <td className="py-1 font-mono">
                  {uploader.username}
                  {isSelf && "（自分）"}
                </td>
                <td className="py-1">
                  <ActionForm action={updateUploaderQuota} submitLabel="変更">
                    <input
                      type="hidden"
                      name="username"
                      value={uploader.username}
                    />
                    <input
                      name="quotaGib"
                      type="number"
                      required
                      min={0}
                      max={MAX_QUOTA_GIB}
                      step={0.01}
                      defaultValue={
                        Math.round((uploader.quotaBytes / GIB) * 100) / 100
                      }
                      aria-label={`${uploader.username} の容量（GiB）`}
                      className={`${INPUT} w-24`}
                    />
                  </ActionForm>
                </td>
                <td
                  className={`py-1 text-right ${uploader.usedBytes > uploader.quotaBytes ? "text-red-600 dark:text-red-400" : ""}`}
                >
                  {formatSize(uploader.usedBytes)}
                </td>
                <td className="py-1 font-mono">{uploader.createdBy ?? "—"}</td>
                <td className="py-1">{formatDateTime(uploader.createdAt)}</td>
                <td className="py-1">
                  {isSelf || onlyOne ? (
                    <span className="text-neutral-500">—</span>
                  ) : (
                    <ActionForm
                      action={removeUploader}
                      submitLabel="外す"
                      confirmLabel="本当に外す"
                      danger
                    >
                      <input
                        type="hidden"
                        name="username"
                        value={uploader.username}
                      />
                    </ActionForm>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      <div className="space-y-2">
        <h2 className="font-semibold">アップローダーを追加</h2>
        <ActionForm action={addUploader} submitLabel="追加" resetOnSuccess>
          <label className="flex flex-col text-sm">
            ユーザー名
            <input
              name="username"
              required
              maxLength={MAX_USERNAME_LENGTH}
              placeholder="4D11"
              className={`${INPUT} font-mono`}
            />
          </label>
          <label className="flex flex-col text-sm">
            容量（GiB）
            <input
              name="quotaGib"
              type="number"
              required
              min={0}
              max={MAX_QUOTA_GIB}
              step={0.01}
              defaultValue={DEFAULT_NEW_QUOTA_GIB}
              className={`${INPUT} w-24`}
            />
          </label>
        </ActionForm>
      </div>
    </section>
  );
}
