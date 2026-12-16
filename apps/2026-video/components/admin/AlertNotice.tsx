import Link from "next/link";

import { openAlertCounts } from "@/lib/blocks";

/** On the admin videos page: a pointer to open warnings, if any. */
export async function AlertNotice() {
  const { open, blocks } = await openAlertCounts();
  if (open === 0) return null;
  return (
    <p
      role="status"
      className="rounded border border-red-500 px-3 py-2 text-red-700 dark:text-red-400"
    >
      未対応の警告が {open} 件あります
      {blocks > 0 && `（うち自動ブロック ${blocks} 件）`}。{" "}
      <Link href="/admin/warnings" className="underline">
        警告を見る
      </Link>
    </p>
  );
}
