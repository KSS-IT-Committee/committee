import Link from "next/link";

import { uploaderOrNotFound } from "@/lib/access";

export default async function AdminLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // Each page checks again (see uploaderOrNotFound); this one keeps the
  // navigation itself from rendering for anyone else.
  const viewer = await uploaderOrNotFound();

  return (
    <div className="space-y-6">
      <nav className="flex flex-wrap items-center gap-4 border-b border-neutral-300 pb-2 text-sm dark:border-neutral-700">
        <Link href="/" className="underline">
          ホーム
        </Link>
        <Link href="/admin/videos" className="underline">
          動画
        </Link>
        <Link href="/admin/playbacks" className="underline">
          視聴記録
        </Link>
        <Link href="/admin/labels" className="underline">
          ラベル
        </Link>
        <Link href="/admin/uploaders" className="underline">
          アップローダー
        </Link>
        <span className="ml-auto text-neutral-500">
          管理者: <span className="font-mono">{viewer.username}</span>
        </span>
      </nav>
      {children}
    </div>
  );
}
