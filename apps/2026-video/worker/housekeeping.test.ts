import { describe, expect, it } from "vitest";

import { chooseEvictions } from "./housekeeping.ts";

describe("chooseEvictions", () => {
  const files = [
    { file: "new", bytes: 40, usedMs: 300 },
    { file: "old", bytes: 40, usedMs: 100 },
    { file: "mid", bytes: 40, usedMs: 200 },
  ];

  it("keeps everything while the cache fits", () => {
    expect(chooseEvictions(files, 120)).toEqual([]);
  });

  it("drops least recently watched first, down to 90% of the budget", () => {
    // 120 bytes against a budget of 100: get under 90.
    expect(chooseEvictions(files, 100)).toEqual(["old"]);
    expect(chooseEvictions(files, 60)).toEqual(["old", "mid"]);
    expect(chooseEvictions(files, 0)).toEqual(["old", "mid", "new"]);
  });
});
