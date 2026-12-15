/**
 * The player's Web Worker: starts the playback, fetches pieces, decrypts
 * them and hands plain fMP4 back to the page. The delivery key and the
 * ticket stay in here. This keeps casual download tools from getting
 * playable data by copying requests out of the network panel; it is not DRM
 * (docs/design.md, "Protection model").
 */

import type { FromWorker, PlayInfo, ToWorker } from "./protocol";

type WorkerScope = {
  postMessage(message: FromWorker, transfer?: Transferable[]): void;
  onmessage: ((event: MessageEvent<ToWorker>) => void) | null;
};
const scope = self as unknown as WorkerScope;

let key: CryptoKey | null = null;
let sessionId = "";
let ticket = "";
let ended = false;
let lastBeat: Omit<Extract<ToWorker, { type: "beat" }>, "type"> = {
  position: 0,
  buffered: 0,
  playing: false,
};

function fromBase64(text: string): Uint8Array<ArrayBuffer> {
  const raw = atob(text);
  const bytes = new Uint8Array(raw.length);
  for (let i = 0; i < raw.length; i++) bytes[i] = raw.charCodeAt(i);
  return bytes;
}

async function reason(response: Response): Promise<string> {
  try {
    const body = (await response.json()) as { error?: string };
    return body.error ?? String(response.status);
  } catch {
    return String(response.status);
  }
}

async function start(videoId: string, quality: number | null): Promise<void> {
  const response = await fetch("/api/play", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoId, quality }),
    credentials: "same-origin",
  });
  if (!response.ok) {
    scope.postMessage({
      type: "start-failed",
      status: response.status,
      reason: await reason(response),
    });
    return;
  }
  const body = (await response.json()) as PlayInfo & {
    key: string;
    ticket: string;
  };
  key = await crypto.subtle.importKey(
    "raw",
    fromBase64(body.key),
    "AES-GCM",
    false,
    ["decrypt"],
  );
  sessionId = body.sessionId;
  ticket = body.ticket;
  ended = false;
  const { key: _key, ticket: _ticket, ...info } = body;
  void _key;
  void _ticket;
  scope.postMessage({ type: "started", info });
}

/** Heartbeat; true when the playback is still on. */
async function beat(): Promise<boolean> {
  if (!sessionId || ended) return false;
  const response = await fetch(`/api/play/${sessionId}/beat`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(lastBeat),
    credentials: "same-origin",
  });
  if (response.status === 409 || response.status === 404) {
    ended = true;
    scope.postMessage({ type: "ended", reason: await reason(response) });
    return false;
  }
  if (!response.ok) return true;
  ticket = ((await response.json()) as { ticket: string }).ticket;
  return true;
}

async function piece(
  id: number,
  quality: number,
  index: number,
  fast: boolean,
): Promise<void> {
  const failed = (status: number, why: string) =>
    scope.postMessage({ type: "piece-failed", id, status, reason: why });
  if (!key || ended) return failed(409, "ended");
  const get = () =>
    fetch(
      `/api/play/${sessionId}/piece?q=${quality}&i=${index}` +
        `&t=${encodeURIComponent(ticket)}${fast ? "&fast=1" : ""}`,
      { credentials: "same-origin" },
    );
  let response = await get();
  // A ticket that ran out (e.g. timers slowed in a background tab): beat
  // for a fresh one and try once more.
  if (
    response.status === 403 &&
    (await reason(response.clone())) === "ticket"
  ) {
    if (await beat()) response = await get();
  }
  if (!response.ok) {
    if (response.status === 409) ended = true;
    return failed(response.status, await reason(response));
  }
  const sealed = new Uint8Array(await response.arrayBuffer());
  if (sealed.length < 28) return failed(502, "short");
  try {
    const plain = await crypto.subtle.decrypt(
      {
        name: "AES-GCM",
        iv: sealed.subarray(0, 12),
        additionalData: new TextEncoder().encode(
          `kss-video:delivery:${sessionId}:${quality}:${index}`,
        ),
      },
      key,
      sealed.subarray(12),
    );
    scope.postMessage({ type: "piece", id, data: plain }, [plain]);
  } catch {
    failed(502, "decrypt");
  }
}

scope.onmessage = (event) => {
  const message = event.data;
  const run = async () => {
    switch (message.type) {
      case "start":
        await start(message.videoId, message.quality);
        break;
      case "piece":
        await piece(message.id, message.quality, message.index, message.fast);
        break;
      case "beat":
        lastBeat = {
          position: message.position,
          buffered: message.buffered,
          playing: message.playing,
        };
        await beat();
        break;
    }
  };
  run().catch(() => {
    if (message.type === "piece") {
      scope.postMessage({
        type: "piece-failed",
        id: message.id,
        status: 0,
        reason: "network",
      });
    } else if (message.type === "start") {
      scope.postMessage({ type: "start-failed", status: 0, reason: "network" });
    }
  });
};
