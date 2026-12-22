import { describe, expect, it } from "bun:test";
import { encryptString } from "../core/crypto";
import type { AppEnv } from "../platform/env";
import { AuthActor } from "./auth";
import { memoryStorage } from "../../test/memory-storage";
import { until } from "../../test/until";

const KEY = "test-encryption-key";

function actorEnv(overrides: Partial<AppEnv> = {}): AppEnv {
  const statement = { bind: () => statement, run: async () => ({}) };
  return {
    ENCRYPTION_KEY: KEY,
    TESLA_AUTH_ISSUER: "",
    DB: { prepare: () => statement },
    ...overrides,
  } as unknown as AppEnv;
}

function fakeJwt(payload: object): string {
  const b64 = btoa(JSON.stringify(payload)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `eyJhbGciOiJSUzI1NiJ9.${b64}.sig`;
}

/** A token endpoint that answers every request with a fresh pair, and records where each went. */
function tokenEndpoint(): { urls: string[]; fetch: typeof fetch } {
  const urls: string[] = [];
  const fake = (async (input: RequestInfo | URL) => {
    urls.push(String(input));
    return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 28_800 });
  }) as typeof fetch;
  return { urls, fetch: fake };
}

describe("AuthActor issuer", () => {
  it("sends the refresh token to Tesla, whatever host the pasted token names", async () => {
    const { urls, fetch } = tokenEndpoint();
    const actor = new AuthActor(memoryStorage(), actorEnv(), fetch);
    const result = await actor.signIn(fakeJwt({ iss: "https://evil.example/oauth2/v3" }), "refresh-1");
    expect(result.ok).toBe(true);
    expect(urls).toEqual(["https://auth.tesla.com/oauth2/v3/token"]);
  });

  it("keeps a China account on Tesla's China issuer", async () => {
    const { urls, fetch } = tokenEndpoint();
    const actor = new AuthActor(memoryStorage(), actorEnv(), fetch);
    await actor.signIn(fakeJwt({ iss: "https://auth.tesla.cn/oauth2/v3" }), "refresh-1");
    expect(urls).toEqual(["https://auth.tesla.cn/oauth2/v3/token"]);
    expect((await actor.getAccessContext())?.apiHost).toBe("https://owner-api.vn.cloud.tesla.cn");
  });

  it("stops refreshing at a foreign issuer stored before the restriction", async () => {
    const { urls, fetch } = tokenEndpoint();
    const storage = memoryStorage();
    await storage.put("auth", {
      account: "default",
      accessEnc: await encryptString(KEY, "access-1"),
      refreshEnc: await encryptString(KEY, "refresh-1"),
      issuer: "https://evil.example/oauth2/v3",
      expiresAt: 0,
      lastRefreshAt: 0,
    });
    const actor = new AuthActor(storage, actorEnv(), fetch);
    expect(await actor.forceRefresh()).toBe(true);
    expect(urls).toEqual(["https://auth.tesla.com/oauth2/v3/token"]);
    expect((storage.data.get("auth") as { issuer: string }).issuer).toBe("https://auth.tesla.com/oauth2/v3");
  });

  it("still follows TESLA_AUTH_ISSUER, the deliberate override", async () => {
    const { urls, fetch } = tokenEndpoint();
    const actor = new AuthActor(
      memoryStorage(),
      actorEnv({ TESLA_AUTH_ISSUER: "http://localhost:9099/oauth2/v3" }),
      fetch,
    );
    await actor.signIn(fakeJwt({ iss: "https://auth.tesla.com/oauth2/v3" }), "refresh-1");
    expect(urls).toEqual(["http://localhost:9099/oauth2/v3/token"]);
  });
});

describe("AuthActor refresh", () => {
  it("clears the last refresh failure on a fresh sign-in", async () => {
    const { fetch } = tokenEndpoint();
    const storage = memoryStorage();
    await storage.put("lastError", "refresh failed: unauthorized");
    const actor = new AuthActor(storage, actorEnv(), fetch);
    expect((await actor.signIn(fakeJwt({ iss: "https://auth.tesla.com/oauth2/v3" }), "refresh-1")).ok).toBe(true);
    expect((await actor.status()).lastError).toBeNull();
  });

  it("refreshes once for callers that arrive while a refresh is under way", async () => {
    const { urls, fetch } = tokenEndpoint();
    const storage = memoryStorage();
    await storage.put("auth", {
      account: "default",
      accessEnc: await encryptString(KEY, "access-1"),
      refreshEnc: await encryptString(KEY, "refresh-1"),
      issuer: "https://auth.tesla.com/oauth2/v3",
      expiresAt: Date.now(),
      lastRefreshAt: 0,
    });
    const actor = new AuthActor(storage, actorEnv(), fetch);
    // Two cars and the alarm at once, as a Durable Object lets them in while Tesla answers.
    const [a, b, forced] = await Promise.all([
      actor.getAccessContext(),
      actor.getAccessContext(),
      actor.forceRefresh(),
    ]);
    expect([a?.token, b?.token, forced]).toEqual(["access-2", "access-2", true]);
    expect(urls).toHaveLength(1);
  });

  it("does not bring back a pair signed out, or replace one signed in, while Tesla answered", async () => {
    const storage = memoryStorage();
    const stale = {
      account: "default",
      accessEnc: await encryptString(KEY, "access-1"),
      refreshEnc: await encryptString(KEY, "refresh-1"),
      issuer: "https://auth.tesla.com/oauth2/v3",
      expiresAt: Date.now(),
      lastRefreshAt: 0,
    };
    // Tesla answers only once the owner has acted.
    let answer: () => void = () => {};
    let asked = 0;
    const actor = new AuthActor(storage, actorEnv(), (async () => {
      asked++;
      await new Promise<void>((resolve) => (answer = resolve));
      return Response.json({ access_token: "access-2", refresh_token: "refresh-2", expires_in: 28_800 });
    }) as typeof fetch);

    await storage.put("auth", stale);
    const refreshed = actor.forceRefresh();
    await until(() => asked === 1);
    await actor.signOut();
    answer();
    expect(await refreshed).toBe(false);
    expect(storage.data.has("auth")).toBe(false);
    expect(await storage.getAlarm()).toBeNull();

    // And a sign-in that lands meanwhile keeps its own pair.
    await storage.put("auth", stale);
    const again = actor.forceRefresh();
    await until(() => asked === 2);
    const signedIn = { ...stale, refreshEnc: await encryptString(KEY, "refresh-new"), lastRefreshAt: 1 };
    await storage.put("auth", signedIn);
    answer();
    await again;
    expect(storage.data.get("auth")).toEqual(signedIn);
  });
});
