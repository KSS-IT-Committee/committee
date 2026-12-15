import { beforeEach, describe, expect, it, vi } from "vitest";

import { loginHostRedirect } from "@/lib/login-host";

describe("loginHostRedirect", () => {
  beforeEach(() => {
    vi.stubEnv("LOGIN_ONLY_HOST", "login.kss-it.com");
  });

  it("redirects a page on the login host to the main site, keeping path and query", () => {
    expect(loginHostRedirect("login.kss-it.com", "/", "", "GET")).toBe(
      "https://2026.kss-it.com/",
    );
    expect(
      loginHostRedirect("login.kss-it.com", "/news/3", "?x=1", "HEAD"),
    ).toBe("https://2026.kss-it.com/news/3?x=1");
  });

  it("matches the host case-insensitively", () => {
    expect(loginHostRedirect("Login.KSS-IT.com", "/", "", "GET")).toBe(
      "https://2026.kss-it.com/",
    );
  });

  it("keeps /login and its sub-paths", () => {
    expect(
      loginHostRedirect("login.kss-it.com", "/login", "?next=x", "GET"),
    ).toBeNull();
    expect(
      loginHostRedirect("login.kss-it.com", "/login/x", "", "GET"),
    ).toBeNull();
  });

  it("does not treat a path that only starts with 'login' as the login page", () => {
    expect(loginHostRedirect("login.kss-it.com", "/loginx", "", "GET")).toBe(
      "https://2026.kss-it.com/loginx",
    );
  });

  it("keeps /api/* (previews call /api/session here)", () => {
    expect(
      loginHostRedirect("login.kss-it.com", "/api/session", "", "GET"),
    ).toBeNull();
  });

  it("keeps non-GET requests (server actions)", () => {
    expect(loginHostRedirect("login.kss-it.com", "/", "", "POST")).toBeNull();
  });

  it("keeps files", () => {
    expect(
      loginHostRedirect("login.kss-it.com", "/images/logo.png", "", "GET"),
    ).toBeNull();
  });

  it("does nothing on other hosts", () => {
    expect(loginHostRedirect("2026.kss-it.com", "/", "", "GET")).toBeNull();
    expect(loginHostRedirect(null, "/", "", "GET")).toBeNull();
  });

  it("does nothing when LOGIN_ONLY_HOST is unset", () => {
    vi.stubEnv("LOGIN_ONLY_HOST", undefined as unknown as string);
    expect(loginHostRedirect("login.kss-it.com", "/", "", "GET")).toBeNull();
  });
});
