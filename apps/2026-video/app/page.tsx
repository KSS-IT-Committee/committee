import { getLoginBaseUrl } from "@kss/shared/session-cookie";
import Link from "next/link";

import { LoginLink } from "@/components/LoginLink";
import { getViewer } from "@/lib/access";

export default async function Home() {
  const viewer = await getViewer();

  if (!viewer) {
    return (
      <section className="space-y-4">
        <h1 className="text-2xl font-bold">映像配信委員会 動画共有</h1>
        <p>動画を見るにはログインしてください。</p>
        <LoginLink loginBaseUrl={getLoginBaseUrl()} />
      </section>
    );
  }

  return (
    <section className="space-y-4">
      <h1 className="text-2xl font-bold">映像配信委員会 動画共有</h1>
      <p>
        <span className="font-mono">{viewer.username}</span> としてログイン中
        {viewer.isUploader && "（アップローダー）"}
      </p>
      {viewer.isUploader && (
        <nav className="flex gap-4">
          <Link href="/admin/videos" className="underline">
            動画の管理
          </Link>
          <Link href="/admin/labels" className="underline">
            ラベルの管理
          </Link>
          <Link href="/admin/uploaders" className="underline">
            アップローダーの管理
          </Link>
        </nav>
      )}
      {viewer.labels.length > 0 ? (
        <div>
          <h2 className="font-semibold">あなたのラベル</h2>
          <ul className="list-disc pl-6">
            {viewer.labels.map((label) => (
              <li key={label.id}>{label.name}</li>
            ))}
          </ul>
        </div>
      ) : (
        !viewer.isUploader && (
          <p>
            閲覧できる動画はまだありません。必要な場合はアップローダーに連絡してください。
          </p>
        )
      )}
    </section>
  );
}
