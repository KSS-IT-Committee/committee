import type { Metadata } from "next";
import Link from "next/link";

import { createLabel } from "@/app/admin/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { uploaderOrNotFound } from "@/lib/access";
import { listLabels } from "@/lib/admin-data";
import { MAX_LABEL_NAME_LENGTH } from "@/lib/admin-input";

export const metadata: Metadata = { title: "ラベル | 映像配信委員会 動画共有" };

export default async function LabelsPage() {
  await uploaderOrNotFound();
  const labelList = await listLabels();

  return (
    <section className="space-y-6">
      <div>
        <h1 className="text-2xl font-bold">ラベル</h1>
        <p className="text-sm text-neutral-500">
          動画を見られるのは、その動画と同じラベルを持つ人だけです。1人が複数のラベルを持てます。
        </p>
      </div>

      <ActionForm action={createLabel} submitLabel="作成" resetOnSuccess>
        <label className="flex flex-col text-sm">
          新しいラベル
          <input
            name="name"
            required
            maxLength={MAX_LABEL_NAME_LENGTH}
            placeholder="例: カメラ班"
            className="rounded border border-neutral-400 bg-transparent px-2 py-1"
          />
        </label>
      </ActionForm>

      {labelList.length === 0 ? (
        <p>ラベルはまだありません。</p>
      ) : (
        <table className="w-full max-w-xl text-left text-sm">
          <thead>
            <tr className="border-b border-neutral-300 dark:border-neutral-700">
              <th className="py-1">ラベル</th>
              <th className="py-1 text-right">人数</th>
            </tr>
          </thead>
          <tbody>
            {labelList.map((label) => (
              <tr
                key={label.id}
                className="border-b border-neutral-200 dark:border-neutral-800"
              >
                <td className="py-1">
                  <Link
                    href={`/admin/labels/${label.id}`}
                    className="underline"
                  >
                    {label.name}
                  </Link>
                </td>
                <td className="py-1 text-right">{label.memberCount}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
