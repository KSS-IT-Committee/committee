"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";

import { deleteForensic } from "@/app/admin/forensic/actions";

/**
 * While a check waits or runs: shows what the worker is doing and reloads
 * the page when it is done. Polls the check's own status every few seconds.
 */
export function ForensicWatch({
  id,
  status,
  stage,
}: {
  id: string;
  status: string;
  stage: string | null;
}) {
  const router = useRouter();
  const [now, setNow] = useState({ status, stage });
  useEffect(() => {
    if (status !== "queued" && status !== "running") return;
    let stopped = false;
    const timer = setInterval(async () => {
      try {
        const res = await fetch(`/api/forensic/${id}`, { cache: "no-store" });
        if (!res.ok || stopped) return;
        const body = (await res.json()) as {
          status?: string;
          stage?: string | null;
        };
        if (typeof body.status !== "string") return;
        setNow({ status: body.status, stage: body.stage ?? null });
        if (body.status !== "queued" && body.status !== "running") {
          router.refresh();
        }
      } catch {
        // Try again at the next tick.
      }
    }, 3000);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [id, status, router]);

  if (now.status === "queued") {
    return (
      <p role="status">順番待ちです（変換中の動画があればその後に調べます）…</p>
    );
  }
  if (now.status === "running") {
    return <p role="status">調べています: {now.stage ?? "…"}</p>;
  }
  return null;
}

/** Delete a check and its result (not while it runs). */
export function DeleteForensicButton({ id }: { id: string }) {
  const router = useRouter();
  const [message, setMessage] = useState<string | null>(null);
  return (
    <span className="space-x-2">
      <button
        type="button"
        onClick={async () => {
          const result = await deleteForensic(id).catch(() => null);
          if (result?.ok) router.push("/admin/forensic");
          else setMessage(result?.message ?? "削除できませんでした");
        }}
        className="cursor-pointer rounded border border-red-500 px-3 py-1 text-sm text-red-600 dark:text-red-400"
      >
        この確認を削除
      </button>
      {message && <span className="text-sm text-red-600">{message}</span>}
    </span>
  );
}
