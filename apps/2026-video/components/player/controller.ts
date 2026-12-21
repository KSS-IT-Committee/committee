import { BLOCKED_TEXT } from "@/lib/alert-rules";
import {
  aheadAfterDrop,
  heldAt,
  pickMediaSource,
  unsupportedText,
} from "@/lib/media-source";
import {
  BUFFER_AHEAD_SECONDS,
  FAST_BELOW_SECONDS,
  pieceAt,
} from "@/lib/play-plan";

import type { FromWorker, PlayInfo, RenditionInfo, ToWorker } from "./protocol";

/**
 * Feeds a <video> through Media Source Extensions from the piece worker:
 * keeps ~30 s buffered ahead of the playhead, one piece request at a time,
 * asks for the fast encoder while less than 20 s is buffered, follows seeks,
 * switches sizes on request and drops what is long behind. Each piece is a
 * self-contained fMP4 (init + one fragment) that already carries its place
 * on the stored timeline; `timestampOffset` shifts the whole size so the
 * video starts at 0 (docs/design.md, "Watching"). iPhones get the same
 * through `ManagedMediaSource` (lib/media-source.ts).
 */

const BEAT_MS = 15_000;
/** How far past a clip's length a frame may end (see limitWindow). */
const CLIP_END_SLACK_SECONDS = 0.1;
const KEEP_BEHIND_SECONDS = 30;
const RETRY_MAX_MS = 10_000;

export type PlayerState = {
  status: "starting" | "ready" | "stopped";
  message: string | null;
  qualities: number[];
  quality: number | null;
};

const END_TEXT: Record<string, string> = {
  replaced:
    "別のタブまたは端末でこの動画か別の動画の再生が始まったため、ここでの再生を止めました。",
  ended: "再生が終了しました。ページを読み込み直すと再開できます。",
  deleted: "この動画は削除されました。",
  changed: "この動画の範囲が変更されました。ページを読み込み直してください。",
  blocked: BLOCKED_TEXT,
};

const PLAY_ERROR_TEXT =
  "再生中にエラーが起きました。ページを読み込み直してください。";

const START_TEXT: Record<string, string> = {
  "not-found": "この動画は見られません。",
  disabled: "この環境では再生できません。",
  unavailable:
    "動画を読み込めませんでした。しばらくしてからやり直してください。",
  blocked: BLOCKED_TEXT,
};

export class PlayerController {
  private readonly worker: Worker;
  private media: MediaSource | null = null;
  /** The system may drop buffered data by itself (iPhone). */
  private managed = false;
  /** How much to keep buffered ahead; less once the system dropped some. */
  private goal = BUFFER_AHEAD_SECONDS;
  private buffer: SourceBuffer | null = null;
  private info: PlayInfo | null = null;
  private rendition: RenditionInfo | null = null;
  /** Pieces in the buffer, and how far each one reached when it went in. */
  private readonly have = new Map<number, number>();
  private pending: { id: number; index: number; quality: number } | null = null;
  private nextId = 0;
  private retryMs = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private appending = false;
  private objectUrl: string | null = null;
  /** Size switches run one after another; a newer one supersedes. */
  private switching: Promise<void> = Promise.resolve();
  private switchCount = 0;
  private switchesRunning = 0;
  private readonly timers: ReturnType<typeof setInterval>[] = [];
  private readonly listeners: [string, () => void][] = [];

  constructor(
    private readonly video: HTMLVideoElement,
    private readonly videoId: string,
    private readonly onState: (state: PlayerState) => void,
  ) {
    this.worker = new Worker(new URL("./piece-worker.ts", import.meta.url), {
      type: "module",
    });
    this.worker.onmessage = (event: MessageEvent<FromWorker>) =>
      this.onMessage(event.data);
    this.emit("starting", null);
    this.send({ type: "start", videoId, quality: null });
  }

  destroy(): void {
    this.stopped = true;
    this.worker.terminate();
    for (const timer of this.timers) clearInterval(timer);
    if (this.retryTimer) clearTimeout(this.retryTimer);
    for (const [name, fn] of this.listeners) {
      this.video.removeEventListener(name, fn);
    }
    this.video.removeAttribute("src");
    this.video.load();
    if (this.objectUrl) URL.revokeObjectURL(this.objectUrl);
    this.objectUrl = null;
  }

  /**
   * Switch to another size: drop what is buffered and refetch from here.
   * Switches are serialized (an abort() during another switch's remove()
   * would throw), and one superseded by a newer switch stops without
   * touching the buffer, so the offset installed is always the chosen
   * size's. Never rejects: a failure stops the player with a message.
   */
  async setQuality(quality: number, notice: string | null = null) {
    if (!this.info || this.stopped) return;
    const next = this.info.renditions.find((r) => r.quality === quality);
    if (!next || next === this.rendition) return;
    this.rendition = next;
    this.pending = null; // whatever arrives for the old size is dropped
    this.have.clear();
    const mine = ++this.switchCount;
    const superseded = () => mine !== this.switchCount || this.stopped;
    const previous = this.switching;
    let finished!: () => void;
    this.switching = new Promise((resolve) => (finished = resolve));
    this.switchesRunning += 1;
    try {
      await previous;
      if (superseded()) return;
      await this.idle();
      if (superseded()) return;
      const buffer = this.buffer;
      const media = this.media;
      if (buffer && media && media.readyState !== "closed") {
        // abort() needs an open source; remove() reopens an ended one.
        if (media.readyState === "open") buffer.abort();
        if (buffer.buffered.length > 0) {
          buffer.remove(0, Infinity);
          await this.idle();
          if (superseded()) return;
        }
        buffer.timestampOffset = -next.offset;
        this.limitWindow(buffer);
      }
    } catch {
      this.stop(PLAY_ERROR_TEXT);
      return;
    } finally {
      this.switchesRunning -= 1;
      finished();
    }
    if (this.stopped) return;
    this.emit("ready", notice);
    this.pump();
  }

  /**
   * A clip's pieces are already cut to its range on the server; the window
   * only drops a stray past its end. Not at the length itself: MSE drops a
   * frame whose *end* passes the window, and the last frame's end lands a
   * hair past the length (timestamp rounding), so it would be lost. Before 0
   * (the sound's encoder priming) is dropped by default. abort() resets the
   * window, so this runs again after every switch.
   */
  private limitWindow(buffer: SourceBuffer): void {
    const info = this.info;
    if (info?.clip && info.duration) {
      buffer.appendWindowEnd = info.duration + CLIP_END_SLACK_SECONDS;
    }
  }

  private send(message: ToWorker): void {
    this.worker.postMessage(message);
  }

  private emit(status: PlayerState["status"], message: string | null): void {
    this.onState({
      status,
      message,
      qualities: this.info?.renditions.map((r) => r.quality) ?? [],
      quality: this.rendition?.quality ?? null,
    });
  }

  private stop(message: string): void {
    this.stopped = true;
    this.video.pause();
    this.emit("stopped", message);
  }

  private onMessage(message: FromWorker): void {
    if (this.stopped) return;
    switch (message.type) {
      case "started":
        this.setUp(message.info);
        break;
      case "start-failed":
        this.stop(START_TEXT[message.reason] ?? START_TEXT.unavailable);
        break;
      case "piece":
        void this.onPiece(message.id, message.data);
        break;
      case "piece-failed":
        this.onPieceFailed(message.id, message.status, message.reason);
        break;
      case "ended":
        this.stop(END_TEXT[message.reason] ?? END_TEXT.ended);
        break;
    }
  }

  private setUp(info: PlayInfo): void {
    this.info = info;
    this.rendition =
      info.renditions.find((r) => r.quality === info.quality) ??
      info.renditions[0];
    const picked = pickMediaSource(window, info.mime);
    if (!picked) {
      this.stop(unsupportedText(navigator.userAgent));
      return;
    }
    this.managed = picked.managed;
    // An iPhone opens a managed source only with AirPlay ruled out: the
    // other device would need a plain address to fetch the video from.
    if (picked.managed) this.video.disableRemotePlayback = true;
    const media = new picked.Source();
    this.media = media;
    media.addEventListener(
      "sourceopen",
      () => {
        if (this.stopped || !this.rendition) return;
        const total =
          info.duration ??
          this.rendition.starts.at(-1)! + this.rendition.seconds.at(-1)!;
        media.duration = total;
        const buffer = media.addSourceBuffer(info.mime);
        buffer.mode = "segments";
        buffer.timestampOffset = -this.rendition.offset;
        this.limitWindow(buffer);
        this.buffer = buffer;
        this.pump();
      },
      { once: true },
    );
    this.objectUrl = URL.createObjectURL(media);
    this.video.src = this.objectUrl;
    for (const name of ["timeupdate", "seeking", "waiting", "playing"]) {
      const fn = () => this.pump();
      this.video.addEventListener(name, fn);
      this.listeners.push([name, fn]);
    }
    // A piece the browser cannot decode closes the source for good.
    const onError = () => this.stop(PLAY_ERROR_TEXT);
    this.video.addEventListener("error", onError);
    this.listeners.push(["error", onError]);
    this.timers.push(setInterval(() => this.pump(), 1000));
    this.timers.push(setInterval(() => this.beat(), BEAT_MS));
    this.emit("ready", info.notice);
  }

  private beat(): void {
    if (this.stopped) return;
    this.send({
      type: "beat",
      position: this.video.currentTime,
      buffered: this.ahead(this.video.currentTime),
      playing: !this.video.paused,
    });
  }

  /** Seconds buffered from `t` on, without a gap. */
  private ahead(t: number): number {
    const ranges = this.buffer?.buffered;
    if (!ranges) return 0;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t + 0.15 && ranges.end(i) > t) {
        return ranges.end(i) - t;
      }
    }
    return 0;
  }

  /** Where a piece just appended ends in the buffer, at most its own end. */
  private reached(index: number): number {
    const { starts, seconds } = this.rendition!;
    const middle = starts[index] + seconds[index] / 2;
    return Math.min(
      starts[index] + seconds[index],
      middle + this.ahead(middle),
    );
  }

  private isBuffered(t: number): boolean {
    const ranges = this.buffer?.buffered;
    if (!ranges) return false;
    for (let i = 0; i < ranges.length; i++) {
      if (ranges.start(i) <= t && ranges.end(i) >= t) return true;
    }
    return false;
  }

  /** Ask for the next missing piece, if more is wanted. */
  private pump(): void {
    const rendition = this.rendition;
    if (
      this.stopped ||
      !rendition ||
      !this.buffer ||
      this.media?.readyState === "closed" ||
      this.pending ||
      this.appending ||
      this.switchesRunning > 0 ||
      this.retryTimer ||
      this.buffer.updating
    ) {
      return;
    }
    const t = this.video.currentTime;
    const { starts, seconds } = rendition;
    // The browser may have dropped data on its own: forget pieces whose
    // middle or end is no longer buffered (half a piece would leave a hole
    // the player can't get past).
    let dropped = false;
    for (const [index, end] of this.have) {
      if (
        !heldAt(starts[index], seconds[index], end).every((at) =>
          this.isBuffered(at),
        )
      ) {
        this.have.delete(index);
        if (starts[index] > t) dropped = true;
      }
    }
    if (dropped && this.managed) this.goal = aheadAfterDrop(this.goal);
    const ahead = this.ahead(t);
    if (ahead >= this.goal) return;
    // A little before t: a piece boundary may sit a few frames off.
    const from = pieceAt(starts, Math.max(0, t - 0.25));
    for (let index = from; index < starts.length; index++) {
      if (starts[index] > t + this.goal) break;
      if (this.have.has(index)) continue;
      this.pending = { id: ++this.nextId, index, quality: rendition.quality };
      this.send({
        type: "piece",
        id: this.pending.id,
        quality: rendition.quality,
        index,
        fast: ahead < FAST_BELOW_SECONDS,
      });
      return;
    }
    this.maybeEnd();
  }

  private maybeEnd(): void {
    const rendition = this.rendition;
    if (!rendition || !this.media || this.media.readyState !== "open") return;
    if (this.buffer?.updating) return;
    if (this.have.has(rendition.starts.length - 1)) {
      const lastEnd =
        rendition.starts.at(-1)! + rendition.seconds.at(-1)! - 0.5;
      if (this.video.currentTime > lastEnd - BUFFER_AHEAD_SECONDS) {
        try {
          this.media.endOfStream();
        } catch {
          // Already ended, or busy; the next pump tries again.
        }
      }
    }
  }

  private async onPiece(id: number, data: ArrayBuffer): Promise<void> {
    const pending = this.pending;
    if (!pending || pending.id !== id) return; // stale: size changed
    this.pending = null;
    this.appending = true;
    let failed = false;
    try {
      // Dropped if the size changed meanwhile (append checks again after
      // waiting for the buffer).
      if (await this.append(data, pending.quality)) {
        this.have.set(pending.index, this.reached(pending.index));
        this.trimBehind();
      }
      this.retryMs = 0;
    } catch {
      failed = true; // No room for it, say. Asked for again in a while.
    } finally {
      this.appending = false;
    }
    if (failed) this.retryLater();
    else this.pump();
  }

  private onPieceFailed(id: number, status: number, reason: string): void {
    if (!this.pending || this.pending.id !== id) return;
    this.pending = null;
    if (status === 409) {
      this.stop(END_TEXT[reason] ?? END_TEXT.ended);
      return;
    }
    if (status === 404) {
      this.stop(START_TEXT["not-found"]);
      return;
    }
    if (status === 429 && reason === "busy-1080" && this.info) {
      const lower = this.info.renditions
        .map((r) => r.quality)
        .filter((q) => q < 1080);
      if (lower.length > 0) {
        // The notice is shown once the switch is done (it emits "ready").
        void this.setQuality(
          Math.max(...lower),
          "1080p は混み合っているため、画質を下げました",
        );
        return;
      }
    }
    // Busy, rate-limited or a network hiccup.
    this.retryLater();
  }

  /** Back off, then ask again. */
  private retryLater(): void {
    if (this.stopped || this.retryTimer) return;
    this.retryMs = Math.min(
      RETRY_MAX_MS,
      this.retryMs ? this.retryMs * 2 : 1000,
    );
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.pump();
    }, this.retryMs);
  }

  private idle(): Promise<void> {
    const buffer = this.buffer;
    if (!buffer || !buffer.updating) return Promise.resolve();
    return new Promise((resolve) =>
      buffer.addEventListener("updateend", () => resolve(), { once: true }),
    );
  }

  private current(quality: number): boolean {
    return this.rendition?.quality === quality && !this.stopped;
  }

  /** Append one piece of `quality`; false if it no longer belongs. */
  private async append(data: ArrayBuffer, quality: number): Promise<boolean> {
    const buffer = this.buffer;
    if (!buffer || !this.media) return false;
    await this.idle();
    if (
      this.media.readyState === "closed" ||
      this.switchesRunning > 0 ||
      !this.current(quality)
    ) {
      return false;
    }
    const once = () =>
      new Promise<void>((resolve, reject) => {
        const done = () => {
          buffer.removeEventListener("error", fail);
          resolve();
        };
        const fail = () => {
          buffer.removeEventListener("updateend", done);
          reject(new Error("append failed"));
        };
        buffer.addEventListener("updateend", done, { once: true });
        buffer.addEventListener("error", fail, { once: true });
        buffer.appendBuffer(data);
      });
    try {
      await once();
    } catch (error) {
      if (!(
        error instanceof DOMException && error.name === "QuotaExceededError"
      )) {
        throw error;
      }
      // Full: drop everything behind the playhead and try once more.
      const t = this.video.currentTime;
      if (t > 1) {
        buffer.remove(0, t - 1);
        await this.idle();
      }
      if (!this.current(quality)) return false;
      await once();
    }
    return true;
  }

  /** Drop what is far behind the playhead, to bound memory. */
  private trimBehind(): void {
    const buffer = this.buffer;
    const rendition = this.rendition;
    if (
      !buffer ||
      !rendition ||
      buffer.updating ||
      buffer.buffered.length === 0
    ) {
      return;
    }
    const t = this.video.currentTime;
    const cut = t - KEEP_BEHIND_SECONDS;
    if (buffer.buffered.start(0) < cut - KEEP_BEHIND_SECONDS) {
      buffer.remove(0, cut);
      for (const index of this.have.keys()) {
        if (rendition.starts[index] + rendition.seconds[index] <= cut) {
          this.have.delete(index);
        }
      }
    }
  }
}
