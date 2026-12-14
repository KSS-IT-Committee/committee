import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DEFAULT_SESSION_TTL_SECONDS,
  getLoginBaseUrl,
  getSessionTtlSeconds,
  LEGACY_SESSION_COOKIE_NAME,
  readSessionToken,
  SESSION_COOKIE_NAME,
  sessionCookieOptions,
} from "@/lib/session-cookie";

function unset(name: string): void {
  vi.stubEnv(name, undefined as unknown as string);
}

describe("session-cookie constants", () => {
  it("SESSION_COOKIE_NAME is 'kss_auth', renamed from 'kss_session'", () => {
    expect(SESSION_COOKIE_NAME).toBe("kss_auth");
    expect(LEGACY_SESSION_COOKIE_NAME).toBe("kss_session");
  });

  it("DEFAULT_SESSION_TTL_SECONDS is 172800 (2 days)", () => {
    expect(DEFAULT_SESSION_TTL_SECONDS).toBe(172800);
    expect(DEFAULT_SESSION_TTL_SECONDS).toBe(60 * 60 * 24 * 2);
  });
});

describe("getLoginBaseUrl", () => {
  beforeEach(() => {
    unset("SESSION_COOKIE_DOMAIN");
    unset("LOGIN_ORIGIN");
  });

  it("returns https URL from SESSION_COOKIE_DOMAIN", () => {
    vi.stubEnv("SESSION_COOKIE_DOMAIN", "2026.kss-it.com");
    expect(getLoginBaseUrl()).toBe("https://2026.kss-it.com/login");
  });

  it("falls back to LOGIN_ORIGIN when domain unset", () => {
    vi.stubEnv("LOGIN_ORIGIN", "http://localhost:3000");
    expect(getLoginBaseUrl()).toBe("http://localhost:3000/login");
  });

  it("trims a single trailing slash from LOGIN_ORIGIN", () => {
    vi.stubEnv("LOGIN_ORIGIN", "http://localhost:3000/");
    expect(getLoginBaseUrl()).toBe("http://localhost:3000/login");
  });

  it("returns relative '/login' when both unset", () => {
    expect(getLoginBaseUrl()).toBe("/login");
  });

  it("LOGIN_ORIGIN wins when both are set (the cookie domain's apex is not the login host)", () => {
    vi.stubEnv("SESSION_COOKIE_DOMAIN", "kss-it.com");
    vi.stubEnv("LOGIN_ORIGIN", "https://2026.kss-it.com");
    expect(getLoginBaseUrl()).toBe("https://2026.kss-it.com/login");
  });
});

describe("readSessionToken", () => {
  function jar(values: Record<string, string>) {
    return {
      get: (name: string) =>
        name in values ? { value: values[name] } : undefined,
    };
  }

  it("reads the current cookie", () => {
    expect(readSessionToken(jar({ kss_auth: "new" }))).toBe("new");
  });

  it("prefers the current cookie over the pre-rename one", () => {
    expect(readSessionToken(jar({ kss_auth: "new", kss_session: "old" }))).toBe(
      "new",
    );
  });

  it("falls back to the pre-rename cookie", () => {
    expect(readSessionToken(jar({ kss_session: "old" }))).toBe("old");
  });

  it("treats an empty current cookie as missing", () => {
    expect(readSessionToken(jar({ kss_auth: "", kss_session: "old" }))).toBe(
      "old",
    );
  });

  it("returns undefined when neither is set", () => {
    expect(readSessionToken(jar({}))).toBeUndefined();
  });
});

describe("getSessionTtlSeconds", () => {
  beforeEach(() => {
    unset("SESSION_TTL_SECONDS");
  });

  it("returns default when unset", () => {
    expect(getSessionTtlSeconds()).toBe(172800);
  });

  it("parses a valid positive integer", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "3600");
    expect(getSessionTtlSeconds()).toBe(3600);
  });

  it("rejects 0 and returns default", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "0");
    expect(getSessionTtlSeconds()).toBe(172800);
  });

  it("rejects negative values and returns default", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "-5");
    expect(getSessionTtlSeconds()).toBe(172800);
  });

  it("returns default for non-numeric (NaN) input", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "abc");
    expect(getSessionTtlSeconds()).toBe(172800);
  });

  it("returns default for empty string (falsy)", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "");
    expect(getSessionTtlSeconds()).toBe(172800);
  });

  it("truncates a decimal via base-10 parseInt", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "12.5");
    expect(getSessionTtlSeconds()).toBe(12);
  });

  it("tolerates surrounding whitespace", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "  60  ");
    expect(getSessionTtlSeconds()).toBe(60);
  });
});

describe("sessionCookieOptions", () => {
  beforeEach(() => {
    unset("SESSION_COOKIE_DOMAIN");
    unset("SESSION_TTL_SECONDS");
    unset("NODE_ENV");
  });

  it("always sets httpOnly, sameSite 'lax', and path '/'", () => {
    const opts = sessionCookieOptions();
    expect(opts.httpOnly).toBe(true);
    expect(opts.sameSite).toBe("lax");
    expect(opts.path).toBe("/");
  });

  it("maxAge reflects SESSION_TTL_SECONDS when set", () => {
    vi.stubEnv("SESSION_TTL_SECONDS", "3600");
    expect(sessionCookieOptions().maxAge).toBe(3600);
  });

  it("maxAge defaults to 172800 when SESSION_TTL_SECONDS unset", () => {
    expect(sessionCookieOptions().maxAge).toBe(172800);
  });

  it("secure is true in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(sessionCookieOptions().secure).toBe(true);
  });

  it("secure is false in development", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(sessionCookieOptions().secure).toBe(false);
  });

  it("secure is false in test env", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(sessionCookieOptions().secure).toBe(false);
  });

  it("includes domain when SESSION_COOKIE_DOMAIN is set", () => {
    vi.stubEnv("SESSION_COOKIE_DOMAIN", "2026.kss-it.com");
    const opts = sessionCookieOptions();
    expect(opts.domain).toBe("2026.kss-it.com");
  });

  it("omits the domain key entirely when unset", () => {
    const opts = sessionCookieOptions();
    expect("domain" in opts).toBe(false);
  });
});
