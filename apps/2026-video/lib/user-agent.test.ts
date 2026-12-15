import { describe, expect, it } from "vitest";

import { deviceLabel } from "./user-agent.ts";

describe("deviceLabel", () => {
  it("names the browser and system", () => {
    expect(
      deviceLabel(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      ),
    ).toBe("Chrome / Windows");
    expect(
      deviceLabel(
        "Mozilla/5.0 (Android 14; Mobile; rv:133.0) Gecko/133.0 Firefox/133.0",
      ),
    ).toBe("Firefox / Android");
    expect(
      deviceLabel(
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.1 Safari/605.1.15",
      ),
    ).toBe("Safari / Mac");
    expect(
      deviceLabel(
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0",
      ),
    ).toBe("Edge / Windows");
  });

  it("shows tools and unknown headers plainly", () => {
    expect(deviceLabel("curl/8.5.0")).toBe("curl / ?");
    expect(deviceLabel(null)).toBe("—");
    expect(deviceLabel("SomethingElse")).toBe("SomethingElse");
  });
});
