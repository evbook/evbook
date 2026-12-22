import { beforeEach, describe, expect, it } from "bun:test";
import type { AppEnv } from "../platform/env";
import { FAKE_API_HOST, FAKE_CLIENT, FAKE_ISSUER, FAKE_LINK_URL, FakeVolvo } from "../../test/fake-volvo";
import { VolvoAuthActor, describeToken, keepAliveAt } from "./volvoAuth";
import { memoryStorage } from "../../test/memory-storage";
import { until } from "../../test/until";

function jwt(claims: Record<string, unknown>): string {
  const b64 = (o: unknown) => btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${b64({ alg: "RS256" })}.${b64(claims)}.signature`;
}

describe("describeToken", () => {
  it("names the client, market and scopes, and nothing that identifies the user or the token", () => {
    const token = jwt({
      azp: "vid-dcr-x",
      market: "CY",
      sub: "user-123",
      scope: "openid energy:state:read",
      email: "a@b.c",
    });
    const line = describeToken({ accessToken: token, expiresInS: 300, refreshExpiresInS: 7_776_000 });
    expect(line).toBe(
      'expires_in=300 refresh_expires_in=7776000 azp="vid-dcr-x" market="CY" scope="openid energy:state:read"',
    );
    expect(line).not.toContain("user-123");
    expect(line).not.toContain("a@b.c");
    expect(line).not.toContain("signature");
  });

  it("copes with a token that is not a JWT", () => {
    expect(describeToken({ accessToken: "opaque", expiresInS: 60, refreshExpiresInS: null })).toBe(
      "expires_in=60 refresh_expires_in=none",
    );
  });
});

describe("keepAliveAt", () => {
  const now = 1_000_000_000_000;
  it("renews well before the refresh token lapses, and at least daily", () => {
    expect(keepAliveAt({ refreshExpiresAt: null }, now)).toBe(now + 24 * 3600_000);
    expect(keepAliveAt({ refreshExpiresAt: now + 90 * 24 * 3600_000 }, now)).toBe(now + 24 * 3600_000);
    expect(keepAliveAt({ refreshExpiresAt: now + 30 * 60_000 }, now)).toBe(now + 24 * 60_000);
  });
});

const ENV = {
  ENCRYPTION_KEY: "test-encryption-key",
  VOLVO_AUTH_ISSUER: FAKE_ISSUER,
  VOLVO_API_HOST: FAKE_API_HOST,
  VOLVO_LINK_URL: FAKE_LINK_URL,
} as unknown as AppEnv;

describe("VolvoAuthActor", () => {
  let fake: FakeVolvo;
  /** Where the actor's requests go: the fake, unless a spec stands in front of it. */
  let send: typeof fetch;
  const actorOf = () => new VolvoAuthActor(memoryStorage(), ENV, ((input, init) => send(input, init)) as typeof fetch);

  beforeEach(() => {
    fake = new FakeVolvo();
    send = fake.fetch as typeof fetch;
  });

  async function connected(): Promise<VolvoAuthActor> {
    const actor = actorOf();
    expect(await actor.setCredentials(FAKE_CLIENT)).toEqual({ ok: true });
    const begun = await actor.beginAuthorization("https://x/api/v1/auth/volvo/callback");
    if (!begun.ok) throw new Error(begun.error);
    const { code, state } = fake.consent(begun.url);
    expect(await actor.completeAuthorization(state, code)).toEqual({ ok: true });
    return actor;
  }

  it("spends a rotating refresh token once, however many callers want a token at the same moment", async () => {
    fake.accessTtlS = 60; // inside the refresh margin: the next ask refreshes
    const actor = await connected();
    // Two cars and a 401's forced refresh at once, as a Durable Object lets them in while Volvo answers.
    const [a, b, forced] = await Promise.all([
      actor.getAccessContext(),
      actor.getAccessContext(),
      actor.forceRefresh(),
    ]);
    expect(a?.token).toBeTruthy();
    expect(b?.token).toBe(a!.token);
    expect(forced).toBe(true);
    expect(fake.calls.filter((c) => c.endsWith("/token"))).toHaveLength(2); // the consent, then one refresh
    expect(await actor.status()).toMatchObject({ connected: true, reauthReason: null, lastError: null });
  });

  it("keeps a grant from a consent completed while the old one was being revoked", async () => {
    const actor = await connected();
    let release!: () => void;
    let revoking = false;
    const held = new Promise<void>((resolve) => (release = resolve));
    const passOn = fake.fetch as typeof fetch;
    send = (async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input instanceof Request ? input.url : input).endsWith("/revoke")) {
        revoking = true;
        await held;
      }
      return passOn(input, init);
    }) as typeof fetch;

    const disconnected = actor.disconnect();
    await until(() => revoking);
    // The owner connects again in another tab while Volvo answers the revoke.
    const begun = await actor.beginAuthorization("https://x/api/v1/auth/volvo/callback");
    if (!begun.ok) throw new Error(begun.error);
    const { code, state } = fake.consent(begun.url);
    expect(await actor.completeAuthorization(state, code)).toEqual({ ok: true });
    release();
    await disconnected;
    expect(await actor.status()).toMatchObject({ connected: true });
  });

  it("does not ask for a new consent on a change of client when there was no grant", async () => {
    const actor = actorOf();
    expect(await actor.setCredentials(FAKE_CLIENT)).toEqual({ ok: true });
    expect(await actor.setCredentials({ mode: "linked", apiKey: FAKE_CLIENT.apiKey })).toEqual({ ok: true });
    expect(await actor.status()).toMatchObject({ connected: false, reauthReason: null });
  });

  it("asks for a new consent on a change of client that drops a grant", async () => {
    const actor = await connected();
    expect(await actor.setCredentials({ mode: "linked", apiKey: FAKE_CLIENT.apiKey })).toEqual({ ok: true });
    expect(await actor.status()).toMatchObject({ connected: false, reauthReason: "client_changed" });
  });
});
