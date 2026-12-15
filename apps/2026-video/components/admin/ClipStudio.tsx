"use client";

import { useCallback, useRef, useState } from "react";

import { createClip } from "@/app/admin/videos/actions";
import { ActionForm } from "@/components/admin/ActionForm";
import { Player } from "@/components/player/Player";
import { formatTimecode, MIN_CLIP_SECONDS } from "@/lib/clip";

const INPUT = "rounded border border-neutral-400 bg-transparent px-2 py-1";
const BUTTON =
  "rounded border border-neutral-400 px-2 py-0.5 text-sm cursor-pointer";

/**
 * The uploader's preview of a converted video with the 切り出し form under
 * it: 「ここを開始に」/「ここを終了に」 copy the player's position into the
 * start/end fields, which can also be typed (docs/design.md "Clips").
 */
export function ClipStudio({
  videoId,
  duration,
  labels,
  maxTitleLength,
}: {
  videoId: string;
  duration: number;
  labels: { id: number; name: string }[];
  maxTitleLength: number;
}) {
  const video = useRef<HTMLVideoElement | null>(null);
  const onVideo = useCallback((element: HTMLVideoElement | null) => {
    video.current = element;
  }, []);
  const [start, setStart] = useState("");
  const [end, setEnd] = useState("");
  const here = () => formatTimecode(video.current?.currentTime ?? 0);

  return (
    <div className="space-y-4">
      <Player videoId={videoId} onVideo={onVideo} />
      <div className="space-y-2">
        <h2 className="font-semibold">切り出し</h2>
        <p className="text-sm text-neutral-500">
          この動画の一部を、別の題名とラベルで見られるようにします。ファイルは増えず、容量も使いません（
          {MIN_CLIP_SECONDS}
          秒以上、{formatTimecode(duration)} まで）。
        </p>
        <ActionForm
          action={createClip}
          submitLabel="切り出しを作る"
          className="max-w-xl"
        >
          <div className="w-full space-y-3">
            <input type="hidden" name="sourceId" value={videoId} />
            <input
              name="title"
              required
              maxLength={maxTitleLength}
              placeholder="題名"
              aria-label="切り出しの題名"
              className={`${INPUT} w-full`}
            />
            <div className="flex flex-wrap items-center gap-2 text-sm">
              <label className="flex items-center gap-1">
                開始
                <input
                  name="start"
                  required
                  value={start}
                  onChange={(event) => setStart(event.target.value)}
                  placeholder="0:00"
                  inputMode="decimal"
                  aria-label="開始"
                  className={`${INPUT} w-24 font-mono`}
                />
              </label>
              <button
                type="button"
                onClick={() => setStart(here())}
                className={BUTTON}
              >
                ここを開始に
              </button>
              <label className="ml-2 flex items-center gap-1">
                終了
                <input
                  name="end"
                  required
                  value={end}
                  onChange={(event) => setEnd(event.target.value)}
                  placeholder={formatTimecode(duration)}
                  inputMode="decimal"
                  aria-label="終了"
                  className={`${INPUT} w-24 font-mono`}
                />
              </label>
              <button
                type="button"
                onClick={() => setEnd(here())}
                className={BUTTON}
              >
                ここを終了に
              </button>
            </div>
            {labels.length === 0 ? (
              <p className="text-sm text-neutral-500">
                ラベルがまだありません。
              </p>
            ) : (
              <div className="flex flex-wrap gap-x-4 gap-y-1 text-sm">
                <span className="text-neutral-500">見られるラベル:</span>
                {labels.map((label) => (
                  <label key={label.id} className="flex items-center gap-1">
                    <input type="checkbox" name="labelIds" value={label.id} />
                    {label.name}
                  </label>
                ))}
              </div>
            )}
          </div>
        </ActionForm>
      </div>
    </div>
  );
}
