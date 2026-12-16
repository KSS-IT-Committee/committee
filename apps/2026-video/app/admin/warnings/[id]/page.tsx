import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";

import { AlertCard } from "@/components/admin/AlertCard";
import { uploaderOrNotFound } from "@/lib/access";
import { getAlert, playbackCodes } from "@/lib/blocks";

export const metadata: Metadata = { title: "警告 | 映像配信委員会 動画共有" };

/** One warning: where the Discord message links to. */
export default async function WarningPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  await uploaderOrNotFound();
  const { id } = await params;
  if (!/^\d{1,15}$/.test(id)) notFound();
  const alert = await getAlert(Number(id));
  if (!alert) notFound();
  const codes = await playbackCodes([alert]);
  return (
    <section className="space-y-4">
      <Link href="/admin/warnings" className="text-sm underline">
        ← 警告
      </Link>
      <AlertCard alert={alert} codes={codes} />
      <p className="text-sm">
        <Link
          href={`/admin/warnings?state=all&user=${encodeURIComponent(alert.username)}`}
          className="underline"
        >
          このユーザーの警告をすべて見る
        </Link>
      </p>
    </section>
  );
}
