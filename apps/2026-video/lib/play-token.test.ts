import { describe, expect, it } from "vitest";

import {
  cacheAad,
  checkTicket,
  CODE_LENGTH,
  deliveryKey,
  makeTicket,
  newPlaybackCode,
  ticketKey,
  viewerKey,
  watermarkSeeds,
} from "./play-token";

const master = Buffer.alloc(32, 7);
const other = Buffer.alloc(32, 8);
const id = "0b8b2c2e-6f5d-4d3a-9a52-3e2f1c0d9b8a";
const now = 1_800_000_000_000;

describe("tickets", () => {
  const key = ticketKey(master);
  const ticket = makeTicket(key, id, now);

  it("accept their own playback until they expire (90 s)", () => {
    expect(checkTicket(key, id, ticket, now)).toBe(true);
    expect(checkTicket(key, id, ticket, now + 90_000)).toBe(true);
    expect(checkTicket(key, id, ticket, now + 91_000)).toBe(false);
  });

  it("refuse other playbacks, other keys and forgeries", () => {
    expect(checkTicket(key, id.replace("0b", "0c"), ticket, now)).toBe(false);
    expect(checkTicket(ticketKey(other), id, ticket, now)).toBe(false);
    const [expires, sig] = ticket.split(".");
    // A later expiry with the old signature.
    expect(checkTicket(key, id, `${Number(expires) + 600}.${sig}`, now)).toBe(
      false,
    );
    expect(checkTicket(key, id, `${expires}.${"A".repeat(43)}`, now)).toBe(
      false,
    );
    expect(checkTicket(key, id, null, now)).toBe(false);
    expect(checkTicket(key, id, "garbage", now)).toBe(false);
  });
});

describe("derived values", () => {
  it("give each playback and viewer its own, from the master key only", () => {
    expect(deliveryKey(master, id)).toHaveLength(32);
    expect(deliveryKey(master, id)).toEqual(deliveryKey(master, id));
    expect(deliveryKey(master, id)).not.toEqual(deliveryKey(other, id));
    expect(deliveryKey(master, id)).not.toEqual(ticketKey(master));
    expect(viewerKey(master, "4D11")).toMatch(/^[0-9a-f]{32}$/);
    expect(viewerKey(master, "4D11")).not.toBe(viewerKey(master, "4D12"));
    expect(viewerKey(master, "4D11")).not.toBe(viewerKey(other, "4D11"));
  });

  it("bind cached pieces to viewer, video, size, piece and mode", () => {
    expect(cacheAad("v", "w", 720, 3, "fast")).toBe(
      "kss-video:cache:v:w:720:3:fast",
    );
  });

  it("make readable codes and watermark seeds in 1..100", () => {
    const code = newPlaybackCode();
    expect(code).toMatch(new RegExp(`^[0-9A-HJKMNP-TV-Z]{${CODE_LENGTH}}$`));
    const seeds = watermarkSeeds(master, id);
    for (const value of Object.values(seeds)) {
      expect(value).toBeGreaterThanOrEqual(1);
      expect(value).toBeLessThanOrEqual(100);
    }
    expect(watermarkSeeds(master, id)).toEqual(seeds);
  });
});
