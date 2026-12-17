/**
 * Pure playback arithmetic shared by the server and the browser player (no
 * Node or DOM APIs here): where each ~4 s piece starts, which piece holds a
 * moment, the per-playback rate limit and the encoder slots. Only erasable
 * TypeScript, so the worker can import it with Node's type stripping.
 */

/** Sizes in the order the picker shows them; 720p is the default. */
export const DEFAULT_QUALITY = 720;

/** The player keeps this much buffered ahead of the playhead. */
export const BUFFER_AHEAD_SECONDS = 30;

/**
 * Below this much buffered ahead the player asks for the fast encoder
 * (ultrafast CRF 28) instead of the normal one (docs/design.md).
 */
export const FAST_BELOW_SECONDS = 20;

/** The size to start with: 720p when there is one, else the largest. */
export function defaultQuality(qualities: number[]): number {
  if (qualities.includes(DEFAULT_QUALITY)) return DEFAULT_QUALITY;
  return Math.max(...qualities);
}

/** Start time of every piece (seconds from the video's start). */
export function pieceStarts(segmentSeconds: number[]): number[] {
  const starts: number[] = [];
  let at = 0;
  for (const seconds of segmentSeconds) {
    starts.push(Math.round(at * 1000) / 1000);
    at += seconds;
  }
  return starts;
}

/** The piece that holds second `t` (the first one before 0, the last after the end). */
export function pieceAt(starts: number[], t: number): number {
  if (starts.length === 0) return -1;
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= t) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/**
 * Requests per key in a sliding window, e.g. pieces per playback per minute.
 * In memory: a restart or the other blue/green container starts afresh,
 * which only ever lets a little more through.
 */
export class WindowLimiter {
  private readonly hits = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  /** Count one request for `key`; false when it is over the limit. */
  take(key: string, now: number): boolean {
    const since = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((at) => at > since);
    if (list.length >= this.limit) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 1000) this.prune(now);
    return true;
  }

  private prune(now: number): void {
    const since = now - this.windowMs;
    for (const [key, list] of this.hits) {
      if (list.every((at) => at <= since)) this.hits.delete(key);
    }
  }
}

/**
 * At most `size` jobs at once (the watermark encoders); the rest wait their
 * turn in order. `acquire` rejects after `timeoutMs` in the queue.
 */
export class Slots {
  private busy = 0;
  private readonly waiting: {
    grant: () => void;
    timer: ReturnType<typeof setTimeout>;
  }[] = [];

  private readonly size: number;

  constructor(size: number) {
    this.size = size;
  }

  get active(): number {
    return this.busy;
  }

  get queued(): number {
    return this.waiting.length;
  }

  acquire(timeoutMs: number): Promise<() => void> {
    if (this.busy < this.size) {
      this.busy += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const entry = {
        grant: () => {
          clearTimeout(entry.timer);
          resolve(this.releaser());
        },
        timer: setTimeout(() => {
          const at = this.waiting.indexOf(entry);
          if (at >= 0) this.waiting.splice(at, 1);
          reject(new Error("busy"));
        }, timeoutMs),
      };
      this.waiting.push(entry);
    });
  }

  private releaser(): () => void {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = this.waiting.shift();
      if (next) next.grant();
      else this.busy -= 1;
    };
  }
}
