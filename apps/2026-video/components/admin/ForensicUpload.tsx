"use client";

import { useRouter } from "next/navigation";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { startForensic } from "@/app/admin/forensic/actions";
import { formatSize } from "@/lib/admin-input";

type Video = { id: string; title: string };

const RETRIES = 6;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

async function serverOffset(id: string): Promise<number | null> {
  try {
    const res = await fetch(`/api/forensic/${id}`, { cache: "no-store" });
    if (!res.ok) return null;
    const body = (await res.json()) as { receivedBytes?: unknown };
    return typeof body.receivedBytes === "number" ? body.receivedBytes : null;
  } catch {
    return null;
  }
}

/**
 * Picks a leaked file (and optionally which video it is), reserves a check
 * with startForensic, sends the file to /api/forensic/<id> piece by piece
 * (retrying a failed piece from where the server got to), then opens the
 * check's page, which shows the result when the worker is done.
 */
export function ForensicUpload({
  videos,
  maxBytes,
}: {
  videos: Video[];
  maxBytes: number;
}) {
  const router = useRouter();
  const [file, setFile] = useState<File | null>(null);
  const [sent, setSent] = useState(0);
  const [job, setJob] = useState<{ id: string; chunkBytes: number } | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);

  useEffect(() => {
    if (!busy) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy]);

  async function send(
    target: { id: string; chunkBytes: number },
    picked: File,
    from: number,
  ) {
    let offset = from;
    let failures = 0;
    while (offset < picked.size && alive.current) {
      const end = Math.min(offset + target.chunkBytes, picked.size);
      let status = 0;
      let received: unknown;
      try {
        const res = await fetch(`/api/forensic/${target.id}?offset=${offset}`, {
          method: "PUT",
          headers: { "Content-Type": "application/octet-stream" },
          body: picked.slice(offset, end),
        });
        status = res.status;
        received = (
          (await res.json().catch(() => ({}))) as {
            receivedBytes?: unknown;
          }
        ).receivedBytes;
      } catch {
        status = 0;
      }
      if ((status === 200 || status === 409) && typeof received === "number") {
        offset = received;
        setSent(offset);
        failures = 0;
        continue;
      }
      if (status === 404) {
        setMessage("この確認はサーバー側で削除されました");
        setJob(null);
        return false;
      }
      if (status === 409) break; // no longer uploading: already complete
      failures += 1;
      if (failures >= RETRIES) {
        setMessage(
          "送信が止まりました。もう一度「送信」を押すと続きから送ります",
        );
        return false;
      }
      await sleep(Math.min(30_000, 1000 * 2 ** failures));
      const at = await serverOffset(target.id);
      if (at !== null) {
        offset = at;
        setSent(offset);
      }
    }
    return alive.current;
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || busy) return;
    const videoId = new FormData(event.currentTarget).get("videoId");
    setBusy(true);
    setMessage(null);
    try {
      let target = job;
      let from = 0;
      if (target) {
        from = (await serverOffset(target.id)) ?? 0;
      } else {
        const result = await startForensic({
          fileName: file.name,
          size: file.size,
          videoId: typeof videoId === "string" && videoId ? videoId : null,
        }).catch(() => ({
          ok: false as const,
          message: "サーバーに接続できませんでした",
        }));
        if (!result.ok) {
          setMessage(result.message);
          return;
        }
        target = { id: result.id, chunkBytes: result.chunkBytes };
        setJob(target);
      }
      setSent(from);
      if (await send(target, file, from)) {
        router.push(`/admin/forensic/${target.id}`);
      }
    } finally {
      setBusy(false);
    }
  }

  const percent =
    file && file.size > 0 ? Math.floor((sent / file.size) * 100) : 0;

  return (
    <form onSubmit={handleSubmit} className="max-w-xl space-y-4">
      <label className="flex flex-col text-sm">
        流出した動画ファイル（{formatSize(maxBytes)} まで）
        <input
          type="file"
          accept="video/*"
          required
          disabled={busy || job !== null}
          onChange={(event) => {
            setFile(event.target.files?.[0] ?? null);
            setSent(0);
            setMessage(null);
          }}
        />
        {file && (
          <span className="text-neutral-500">{formatSize(file.size)}</span>
        )}
      </label>
      <label className="flex flex-col text-sm">
        どの動画か（分からなければ「自動」）
        <select
          name="videoId"
          disabled={busy || job !== null}
          className="rounded border border-neutral-400 bg-transparent px-2 py-1"
          defaultValue=""
        >
          <option value="">自動（すべての動画と照合）</option>
          {videos.map((video) => (
            <option key={video.id} value={video.id}>
              {video.title}
            </option>
          ))}
        </select>
      </label>
      <button
        type="submit"
        disabled={!file || busy || (file !== null && file.size > maxBytes)}
        className="cursor-pointer rounded border border-neutral-400 px-3 py-1 text-sm disabled:opacity-50"
      >
        {job ? "続きを送信" : "送信して調べる"}
      </button>
      {(busy || job) && (
        <div
          className="h-3 w-full overflow-hidden rounded bg-neutral-200 dark:bg-neutral-800"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <div
            className="h-full bg-green-600"
            style={{ width: `${percent}%` }}
          />
        </div>
      )}
      {busy && (
        <p className="text-sm" role="status">
          送信中… {percent}%。このタブを閉じないでください
        </p>
      )}
      {message && (
        <p className="text-sm text-red-600 dark:text-red-400" role="alert">
          {message}
        </p>
      )}
    </form>
  );
}
