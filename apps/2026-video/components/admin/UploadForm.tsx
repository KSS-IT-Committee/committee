"use client";

import Link from "next/link";
import { type FormEvent, useEffect, useRef, useState } from "react";

import { cancelUpload, startUpload } from "@/app/admin/videos/actions";
import { formatSize } from "@/lib/admin-input";
import { MAX_TITLE_LENGTH } from "@/lib/upload-rules";

type Label = { id: number; name: string };

type Phase =
  | { kind: "idle" }
  | { kind: "starting" }
  | { kind: "uploading"; id: string }
  | { kind: "paused"; id: string; reason: string }
  | { kind: "done"; id: string }
  | { kind: "cancelled" };

const RETRIES_BEFORE_PAUSE = 6;

const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

function titleFromFileName(name: string): string {
  const dot = name.lastIndexOf(".");
  return (dot > 0 ? name.slice(0, dot) : name).slice(0, MAX_TITLE_LENGTH);
}

/**
 * Picks a file, reserves room with startUpload, then sends the file to
 * /api/uploads/<id> one piece at a time. A failed piece is retried with
 * growing waits; after several failures in a row the upload pauses and can
 * be resumed from where the server says it got to (same tab only).
 */
export function UploadForm({ labels }: { labels: Label[] }) {
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [phase, setPhase] = useState<Phase>({ kind: "idle" });
  const [sent, setSent] = useState(0);
  const [message, setMessage] = useState<string | null>(null);
  const chunkBytes = useRef(0);
  // Each transfer (start or resume) takes a new number; cancelling or
  // starting another bumps it, and a transfer whose number is stale stops at
  // its next step instead of acting on an upload that has moved on.
  const run = useRef(0);

  const busy = phase.kind === "starting" || phase.kind === "uploading";

  // Warn before closing the tab mid-upload.
  useEffect(() => {
    if (!busy && phase.kind !== "paused") return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [busy, phase.kind]);

  /** Where the server's copy ends, or null if it can't be asked. */
  async function serverOffset(id: string): Promise<number | null> {
    try {
      const res = await fetch(`/api/uploads/${id}`, { cache: "no-store" });
      if (!res.ok) return null;
      const body = (await res.json()) as { receivedBytes?: unknown };
      return typeof body.receivedBytes === "number" ? body.receivedBytes : null;
    } catch {
      return null;
    }
  }

  /** One piece; the server's reply, or null if it never fully arrived. */
  async function putPiece(
    id: string,
    offset: number,
    piece: Blob,
  ): Promise<{
    status: number;
    body: { receivedBytes?: number; status?: string };
  } | null> {
    try {
      const res = await fetch(`/api/uploads/${id}?offset=${offset}`, {
        method: "PUT",
        headers: { "Content-Type": "application/octet-stream" },
        body: piece,
      });
      const body = (await res.json().catch(() => ({}))) as {
        receivedBytes?: number;
        status?: string;
      };
      return { status: res.status, body };
    } catch {
      return null;
    }
  }

  async function send(token: number, id: string, picked: File, from: number) {
    const alive = () => run.current === token;
    setPhase({ kind: "uploading", id });
    let offset = from;
    let failures = 0;
    while (offset < picked.size) {
      const end = Math.min(offset + chunkBytes.current, picked.size);
      const reply = await putPiece(id, offset, picked.slice(offset, end));
      if (!alive()) return;

      const received = reply?.body.receivedBytes;
      if (reply?.status === 200 && typeof received === "number") {
        offset = received;
        setSent(offset);
        failures = 0;
        continue;
      }
      if (reply?.status === 404) {
        run.current += 1;
        setPhase({ kind: "cancelled" });
        setMessage("このアップロードはサーバー側で削除されました");
        return;
      }
      if (reply?.status === 409) {
        if (reply.body.status && reply.body.status !== "uploading") break;
        if (typeof received === "number") {
          offset = received;
          setSent(offset);
          continue;
        }
      }

      // Failed, or the reply was lost: wait, then ask the server where its
      // copy ends, so a piece it did store isn't sent (or counted) twice.
      failures += 1;
      if (failures >= RETRIES_BEFORE_PAUSE) {
        setPhase({
          kind: "paused",
          id,
          reason:
            reply && reply.status !== 200
              ? `サーバーがエラーを返しました（${reply.status}）`
              : "通信が切れました",
        });
        return;
      }
      await sleep(Math.min(30_000, 1000 * 2 ** failures));
      if (!alive()) return;
      const resumeAt = await serverOffset(id);
      if (!alive()) return;
      if (resumeAt !== null) {
        offset = resumeAt;
        setSent(offset);
      }
    }
    if (!alive()) return;
    setSent(picked.size);
    setPhase({ kind: "done", id });
  }

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file || busy) return;
    const formData = new FormData(event.currentTarget);
    const labelIds = formData.getAll("labelIds").map((value) => Number(value));
    const token = ++run.current;
    setMessage(null);
    setSent(0);
    setPhase({ kind: "starting" });
    let result;
    try {
      result = await startUpload({
        title,
        labelIds,
        fileName: file.name,
        size: file.size,
      });
    } catch {
      result = {
        ok: false as const,
        message: "サーバーに接続できませんでした",
      };
    }
    if (run.current !== token) return;
    if (!result.ok) {
      setPhase({ kind: "idle" });
      setMessage(result.message);
      return;
    }
    chunkBytes.current = result.chunkBytes;
    await send(token, result.id, file, 0);
  }

  async function resume() {
    if (phase.kind !== "paused" || !file) return;
    const id = phase.id;
    const token = ++run.current;
    setMessage(null);
    const from = await serverOffset(id);
    if (run.current !== token) return;
    if (from === null) {
      setMessage(
        "サーバーに接続できません。少し待ってからもう一度押してください",
      );
      return;
    }
    await send(token, id, file, from);
  }

  async function cancel() {
    if (phase.kind !== "uploading" && phase.kind !== "paused") return;
    const id = phase.id;
    // Stop sending right away, whatever the server says.
    run.current += 1;
    const result = await cancelUpload(id).catch(() => null);
    if (result?.ok) {
      setPhase({ kind: "cancelled" });
      setMessage(result.message);
      return;
    }
    // Keep the id so 中止 can be pressed again (or the upload resumed).
    setPhase({
      kind: "paused",
      id,
      reason: "中止できませんでした",
    });
    setMessage(
      result?.message ??
        "サーバーに接続できず、中止できませんでした。もう一度押してください",
    );
  }

  const total = file?.size ?? 0;
  const percent = total > 0 ? Math.floor((sent / total) * 100) : 0;
  const locked = phase.kind !== "idle" && phase.kind !== "cancelled";

  return (
    <form onSubmit={handleSubmit} className="max-w-xl space-y-4">
      <label className="flex flex-col text-sm">
        動画ファイル
        <input
          type="file"
          accept="video/*"
          required
          disabled={locked}
          onChange={(event) => {
            const picked = event.target.files?.[0] ?? null;
            setFile(picked);
            if (picked && !title) setTitle(titleFromFileName(picked.name));
            setPhase({ kind: "idle" });
            setMessage(null);
            setSent(0);
          }}
        />
        {file && (
          <span className="text-neutral-500">{formatSize(file.size)}</span>
        )}
      </label>

      <label className="flex flex-col text-sm">
        題名
        <input
          name="title"
          required
          maxLength={MAX_TITLE_LENGTH}
          value={title}
          disabled={locked}
          onChange={(event) => setTitle(event.target.value)}
          className="rounded border border-neutral-400 bg-transparent px-2 py-1"
        />
      </label>

      <fieldset className="text-sm" disabled={locked}>
        <legend>見られるラベル（あとで変更できます）</legend>
        {labels.length === 0 ? (
          <p className="text-neutral-500">
            ラベルがまだありません。アップローダー以外は誰も見られません。
          </p>
        ) : (
          <div className="flex flex-wrap gap-x-4 gap-y-1">
            {labels.map((label) => (
              <label key={label.id} className="flex items-center gap-1">
                <input type="checkbox" name="labelIds" value={label.id} />
                {label.name}
              </label>
            ))}
          </div>
        )}
      </fieldset>

      {!locked && (
        <button
          type="submit"
          disabled={!file}
          className="cursor-pointer rounded border border-neutral-400 px-3 py-1 text-sm disabled:opacity-50"
        >
          アップロード
        </button>
      )}

      {(phase.kind === "uploading" ||
        phase.kind === "paused" ||
        phase.kind === "done" ||
        phase.kind === "starting") && (
        <div className="space-y-2">
          <div
            className="h-3 w-full overflow-hidden rounded bg-neutral-200 dark:bg-neutral-800"
            role="progressbar"
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={percent}
          >
            <div
              className={`h-full ${phase.kind === "paused" ? "bg-amber-500" : "bg-green-600"}`}
              style={{ width: `${percent}%` }}
            />
          </div>
          <p className="text-sm" role="status">
            {phase.kind === "starting" && "準備中…"}
            {phase.kind === "uploading" &&
              `送信中… ${percent}%（${formatSize(sent)} / ${formatSize(total)}）。このタブを閉じないでください`}
            {phase.kind === "paused" &&
              `一時停止: ${phase.reason}。${percent}% まで送信済みです`}
            {phase.kind === "done" &&
              "アップロードが完了しました。変換を待っています。"}
          </p>
          <div className="flex gap-2">
            {phase.kind === "paused" && (
              <button
                type="button"
                onClick={resume}
                className="cursor-pointer rounded border border-neutral-400 px-3 py-1 text-sm"
              >
                再開
              </button>
            )}
            {(phase.kind === "uploading" || phase.kind === "paused") && (
              <button
                type="button"
                onClick={cancel}
                className="cursor-pointer rounded border border-red-500 px-3 py-1 text-sm text-red-600 dark:text-red-400"
              >
                中止
              </button>
            )}
            {phase.kind === "done" && (
              <Link href={`/admin/videos/${phase.id}`} className="underline">
                動画のページへ
              </Link>
            )}
          </div>
        </div>
      )}

      {message && (
        <p
          className={`text-sm ${phase.kind === "cancelled" ? "" : "text-red-600 dark:text-red-400"}`}
          role="alert"
        >
          {message}
        </p>
      )}
    </form>
  );
}
