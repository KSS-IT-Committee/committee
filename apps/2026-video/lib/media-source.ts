/**
 * Which Media Source the browser offers. iPhones only have Apple's
 * `ManagedMediaSource` (iOS 17.1+, in Safari and every other iPhone browser):
 * the same API, except that the system may drop buffered data whenever it
 * needs the memory (docs/design.md, "iPhone"). Everything with the ordinary
 * `MediaSource` keeps using that.
 */

type Scope = {
  MediaSource?: typeof MediaSource;
  ManagedMediaSource?: typeof MediaSource;
};

export function pickMediaSource(
  scope: Scope,
  mime: string,
): { Source: typeof MediaSource; managed: boolean } | null {
  if (scope.MediaSource?.isTypeSupported(mime)) {
    return { Source: scope.MediaSource, managed: false };
  }
  if (scope.ManagedMediaSource?.isTypeSupported(mime)) {
    return { Source: scope.ManagedMediaSource, managed: true };
  }
  return null;
}

/** What to tell a viewer whose browser has neither. */
export function unsupportedText(userAgent: string): string {
  return /iPhone|iPod/.test(userAgent)
    ? "このiPhoneでは再生できません。iOS 17.1以降に更新してから、もう一度開いてください。"
    : "このブラウザでは再生できません。ブラウザを最新版に更新するか、ChromeまたはFirefoxを使ってください。";
}

/** Never ask for less than this ahead, however often data is dropped. */
export const MIN_AHEAD_SECONDS = 12;

/**
 * How much to keep buffered after the system dropped data the player had
 * not reached yet: half as much, so it isn't fetched again and again.
 */
export function aheadAfterDrop(ahead: number): number {
  return Math.max(MIN_AHEAD_SECONDS, ahead / 2);
}

/**
 * The moments that must be buffered for a piece to still be whole: its middle
 * and just before where it `reached` when it went in. Never before the
 * middle, so a very short piece isn't judged by the one before it.
 */
export function heldAt(
  start: number,
  seconds: number,
  reached: number,
): [number, number] {
  const middle = start + seconds / 2;
  return [middle, Math.max(middle, reached - 0.1)];
}
