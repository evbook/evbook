import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { SessionInfo } from "@shared/api-types";
import { resetCar } from "../../test/db";
import { authed, login } from "../../test/http";
import { isDevAutoLogin } from "./auth";
import type { AppEnv } from "../platform/env";

/** Session handling and route guarding, through the real Hono app. */

const CAR_ID = 41;

describe("authentication", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("reports session state without credentials", async () => {
    const res = await SELF.fetch("https://x/api/v1/session");
    expect(res.status).toBe(200);
    const body = (await res.json()) as SessionInfo;
    expect(body).toMatchObject({ authenticated: false, setupRequired: false });
  });

  it("rejects a wrong password", async () => {
    const res = await SELF.fetch("https://x/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: "nope" }),
    });
    expect(res.status).toBe(401);
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("rejects a request with no password field", async () => {
    const res = await SELF.fetch("https://x/api/v1/auth/login", { method: "POST", body: "{}" });
    expect(res.status).toBe(401);
  });

  it("answers a body that is JSON but not an object as a wrong password, not a crash", async () => {
    for (const body of ["null", "[]", "42", '{"password":7}']) {
      const res = await SELF.fetch("https://x/api/v1/auth/login", { method: "POST", body });
      expect(res.status, body).toBe(401);
    }
  });

  it("refuses Tesla tokens sent as a JSON null", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/auth/tesla", { method: "POST", body: "null" })).status).toBe(400);
  });

  it("guards every data endpoint", async () => {
    for (const path of ["/api/v1/cars", "/api/v1/settings", "/api/v1/summaries", "/api/v1/cars/1/settings"]) {
      const res = await SELF.fetch(`https://x${path}`);
      expect(res.status, path).toBe(401);
    }
  });

  it("refuses a signed-in write that a page on another origin sent", async () => {
    const cookie = await login();
    for (const site of ["same-site", "cross-site"]) {
      const res = await authed(cookie, "/api/v1/version/check", {
        method: "POST",
        headers: { "sec-fetch-site": site },
      });
      expect(res.status, site).toBe(403);
      expect(await res.json()).toEqual({ error: "cross_site_request" });
    }
    const login403 = await SELF.fetch("https://x/api/v1/auth/login", {
      method: "POST",
      headers: { "content-type": "application/json", "sec-fetch-site": "same-site" },
      body: JSON.stringify({ password: "test-password" }),
    });
    expect(login403.status).toBe(403);
    expect(login403.headers.get("set-cookie")).toBeNull();
  });

  it("accepts the app's own writes and reads from anywhere", async () => {
    const cookie = await login();
    const own = await authed(cookie, "/api/v1/settings", {
      method: "PUT",
      headers: { "sec-fetch-site": "same-origin" },
      body: JSON.stringify({}),
    });
    expect(own.status).toBe(200);
    const read = await authed(cookie, "/api/v1/cars", { headers: { "sec-fetch-site": "cross-site" } });
    expect(read.status).toBe(200);
  });

  it("accepts the session cookie it issued", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/cars");
    expect(res.status).toBe(200);
  });

  it("signs out by clearing the session cookie", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/auth/logout", { method: "DELETE" });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });

    const cleared = res.headers.get("set-cookie") ?? "";
    expect(cleared).toMatch(/^evbook_session=;/);
    expect(cleared).toMatch(/Max-Age=0/i);
    expect(cleared).toMatch(/Path=\//i);

    // A browser that dropped the cookie is signed out.
    const session = (await (await SELF.fetch("https://x/api/v1/session")).json()) as SessionInfo;
    expect(session.authenticated).toBe(false);
  });

  it("rejects a forged cookie", async () => {
    const res = await authed(`evbook_session=${Date.now() + 60_000}.forged`, "/api/v1/cars");
    expect(res.status).toBe(401);
  });

  it("serves the health check unauthenticated", async () => {
    const res = await SELF.fetch("https://x/health_check");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true });
  });

  it("404s unknown API paths rather than serving the SPA", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/does-not-exist");
    expect(res.status).toBe(404);
  });
});

/**
 * The flag lives in the worker's env, which a running test cannot rewrite, so the
 * gate is exercised directly and the wired-up worker is checked to be flag-free.
 */
describe("dev auto-login", () => {
  const req = (url: string) => new Request(url);

  it("signs in a loopback request when the flag is set", () => {
    for (const host of ["localhost", "127.0.0.1", "[::1]"]) {
      expect(isDevAutoLogin({ DEV_AUTOLOGIN: "true" } as Env, req(`http://${host}/api/v1/cars`)), host).toBe(true);
    }
  });

  it("stays inert for a non-loopback host", () => {
    for (const host of ["evbook.example.com", "localhost.evil.com", "127.0.0.1.evil.com", "x"]) {
      expect(isDevAutoLogin({ DEV_AUTOLOGIN: "true" } as Env, req(`https://${host}/api/v1/cars`)), host).toBe(false);
    }
  });

  it("stays inert on Node for a caller elsewhere on the network that names localhost", () => {
    const on = (peer: string | undefined) =>
      isDevAutoLogin(
        { DEV_AUTOLOGIN: "true", peerAddress: () => peer } as unknown as Env & AppEnv,
        req("http://localhost/"),
      );
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) expect(on(peer), peer).toBe(true);
    for (const peer of ["192.168.1.20", "203.0.113.7", "::ffff:10.0.0.2", undefined])
      expect(on(peer), peer).toBe(false);
  });

  it('stays inert on localhost unless the flag is exactly "true"', () => {
    for (const value of ["", "1", "yes", "TRUE", undefined as unknown as string]) {
      expect(isDevAutoLogin({ DEV_AUTOLOGIN: value } as Env, req("http://localhost/api/v1/cars")), value).toBe(false);
    }
  });

  it("is off for the rest of the suite, so localhost still needs a session", async () => {
    expect(env.DEV_AUTOLOGIN).toBe("");
    expect((await SELF.fetch("http://localhost/api/v1/cars")).status).toBe(401);
  });
});
