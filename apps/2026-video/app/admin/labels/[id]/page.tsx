import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import {
  addLabelMembers,
  deleteLabel,
  removeLabelMember,
  renameLabel,
} from "@/app/admin/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { uploaderOrNotFound } from "@/lib/access";
import { getLabel, listLabelMembers } from "@/lib/admin-data";
import { MAX_LABEL_NAME_LENGTH, parseId } from "@/lib/admin-input";
import { formatDateTime } from "@/lib/format";

export const metadata: Metadata = {
  title: "ラベルの編集 | 映像配信委員会 動画共有",
};

export default async function LabelPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await uploaderOrNotFound();
  const id = parseId((await params).id);
  if (id === null) notFound();
  const label = await getLabel(id);
  if (!label) notFound();
  const members = await listLabelMembers(id);

  return (
    <section className="space-y-8">
      <div>
        <Link href="/admin/labels" className="text-sm underline">
          ← ラベル一覧
        </Link>
        <h1 className="text-2xl font-bold">{label.name}</h1>
        <p className="text-sm text-neutral-500">{members.length}人</p>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">メンバーを追加</h2>
        <ActionForm
          action={addLabelMembers}
          submitLabel="追加"
          resetOnSuccess
          className="max-w-xl"
        >
          <input type="hidden" name="labelId" value={label.id} />
          <label className="flex w-full flex-col text-sm">
            ユーザー名（スペース・改行・カンマ区切りで複数可）
            <textarea
              name="usernames"
              required
              rows={3}
              placeholder="4D11 4D12 4D13"
              className="rounded border border-neutral-400 bg-transparent px-2 py-1 font-mono"
            />
          </label>
        </ActionForm>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">メンバー</h2>
        {members.length === 0 ? (
          <p className="text-sm">まだ誰もいません。</p>
        ) : (
          <table className="w-full max-w-2xl text-left text-sm">
            <thead>
              <tr className="border-b border-neutral-300 dark:border-neutral-700">
                <th className="py-1">ユーザー名</th>
                <th className="py-1">追加した人</th>
                <th className="py-1">追加日時</th>
                <th className="py-1" />
              </tr>
            </thead>
            <tbody>
              {members.map((member) => (
                <tr
                  key={member.username}
                  className="border-b border-neutral-200 dark:border-neutral-800"
                >
                  <td className="py-1 font-mono">{member.username}</td>
                  <td className="py-1 font-mono">{member.createdBy ?? "—"}</td>
                  <td className="py-1">{formatDateTime(member.createdAt)}</td>
                  <td className="py-1">
                    <ActionForm
                      action={removeLabelMember}
                      submitLabel="外す"
                      confirmLabel="本当に外す"
                      danger
                    >
                      <input type="hidden" name="labelId" value={label.id} />
                      <input
                        type="hidden"
                        name="username"
                        value={member.username}
                      />
                    </ActionForm>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">名前を変更</h2>
        <ActionForm action={renameLabel} submitLabel="変更">
          <input type="hidden" name="id" value={label.id} />
          <input
            name="name"
            required
            maxLength={MAX_LABEL_NAME_LENGTH}
            defaultValue={label.name}
            aria-label="新しい名前"
            className="rounded border border-neutral-400 bg-transparent px-2 py-1"
          />
        </ActionForm>
      </div>

      <div className="space-y-2">
        <h2 className="font-semibold">ラベルを削除</h2>
        <p className="text-sm text-neutral-500">
          {members.length}
          人全員からこのラベルが外れます。元に戻せません。
        </p>
        <ActionForm
          action={deleteLabel}
          submitLabel="削除"
          confirmLabel="もう一度押すと削除"
          danger
        >
          <input type="hidden" name="id" value={label.id} />
        </ActionForm>
      </div>
    </section>
  );
}
