"use client";

import { useEffect, useRef, useState } from "react";

import { PlayerController, type PlayerState } from "./controller";

/**
 * The video player for viewers (/watch/<id>) and the uploader's preview
 * (/admin/videos/<id>): the browser's own controls plus a size picker.
 * Everything else is in controller.ts and piece-worker.ts.
 */
export function Player({
  videoId,
  onVideo,
}: {
  videoId: string;
  /** Hands the <video> element out (the clip form reads its position). */
  onVideo?: (video: HTMLVideoElement | null) => void;
}) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const controllerRef = useRef<PlayerController | null>(null);
  const [state, setState] = useState<PlayerState>({
    status: "starting",
    message: null,
    qualities: [],
    quality: null,
  });

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const controller = new PlayerController(video, videoId, setState);
    controllerRef.current = controller;
    onVideo?.(video);
    return () => {
      onVideo?.(null);
      controller.destroy();
      controllerRef.current = null;
    };
  }, [videoId, onVideo]);

  return (
    <div className="space-y-2">
      <video
        ref={videoRef}
        controls
        playsInline
        disablePictureInPicture
        controlsList="nodownload noplaybackrate"
        onContextMenu={(event) => event.preventDefault()}
        className="aspect-video w-full bg-black"
      />
      <div className="flex flex-wrap items-center gap-3 text-sm">
        {state.qualities.length > 0 && (
          <label className="flex items-center gap-2">
            画質
            <select
              value={state.quality ?? ""}
              disabled={state.status === "stopped"}
              onChange={(event) => {
                // setQuality reports failures itself (the player stops with
                // a message); this only keeps a rejection from going unseen.
                controllerRef.current
                  ?.setQuality(Number(event.target.value))
                  .catch(() => {});
              }}
              className="rounded border border-neutral-400 bg-transparent px-1 py-0.5"
            >
              {state.qualities.map((q) => (
                <option key={q} value={q}>
                  {q}p
                </option>
              ))}
            </select>
          </label>
        )}
        {state.status === "starting" && (
          <span className="text-neutral-500">読み込み中…</span>
        )}
        {state.message && (
          <span
            role="status"
            className={
              state.status === "stopped"
                ? "text-red-700 dark:text-red-400"
                : "text-amber-700 dark:text-amber-400"
            }
          >
            {state.message}
          </span>
        )}
      </div>
    </div>
  );
}
