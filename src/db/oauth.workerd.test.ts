import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { clearTables } from "../../test/db";
import { createGrant, issueTokens, registerClient, spendToken, sweepOAuth } from "./oauth";

const NOW = Date.UTC(2026, 11, 1);
const DAY = 86_400_000;

const count = async (table: string) =>
  (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;

async function grantFor(clientId: string, at: number): Promise<number> {
  return createGrant(env.DB, {
    clientId,
    passwordFp: "fp",
    codeHash: `code-${clientId}-${at}`,
    codeChallenge: "c".repeat(43),
    redirectUri: "http://127.0.0.1/cb",
    now: at,
  });
}

describe("OAuth storage", () => {
  beforeEach(() => clearTables("oauth_tokens", "oauth_grants", "oauth_clients"));

  it("spends a code once, and recognises it coming back", async () => {
    const clientId = await registerClient(env.DB, { name: "A", redirectUris: ["http://127.0.0.1/cb"] }, NOW);
    const grantId = await grantFor(clientId, NOW);
    const hash = `code-${clientId}-${NOW}`;
    expect(await spendToken(env.DB, hash, "code", NOW + 1)).toMatchObject({
      status: "ok",
      token: { grantId, clientId },
    });
    // Same-millisecond replay (as under a race or clamped clock) is still caught.
    expect(await spendToken(env.DB, hash, "code", NOW + 1)).toEqual({ status: "replayed", grantId });
    expect(await spendToken(env.DB, hash, "code", NOW + 2)).toEqual({ status: "replayed", grantId });
    expect(await spendToken(env.DB, "nope", "code", NOW + 2)).toEqual({ status: "invalid" });
    // A code of the right value spent as the wrong kind is not a refresh token.
    expect(await spendToken(env.DB, hash, "refresh", NOW + 2)).toEqual({ status: "invalid" });
  });

  it("does not spend an expired code", async () => {
    const clientId = await registerClient(env.DB, { name: "A", redirectUris: ["http://127.0.0.1/cb"] }, NOW);
    await grantFor(clientId, NOW);
    expect(await spendToken(env.DB, `code-${clientId}-${NOW}`, "code", NOW + 61_000)).toEqual({ status: "invalid" });
  });

  it("sweeps what has expired, and what nothing points at any more", async () => {
    // Connected: a live refresh token. Stays.
    const kept = await registerClient(env.DB, { name: "Kept", redirectUris: ["http://127.0.0.1/cb"] }, NOW - 10 * DAY);
    const keptGrant = await grantFor(kept, NOW - 10 * DAY);
    await issueTokens(env.DB, keptGrant, {
      accessHash: "a1",
      accessExpiresAt: NOW - DAY,
      refreshHash: "r1",
      refreshExpiresAt: NOW + 30 * DAY,
    });
    // Approved once, code never exchanged: the grant goes, the client after a day.
    const abandoned = await registerClient(
      env.DB,
      { name: "Gone", redirectUris: ["http://127.0.0.1/cb"] },
      NOW - 2 * DAY,
    );
    await grantFor(abandoned, NOW - 2 * DAY);
    // Registered an hour ago, never approved: kept until a day has passed.
    await registerClient(env.DB, { name: "New", redirectUris: ["http://127.0.0.1/cb"] }, NOW - 3_600_000);

    await sweepOAuth(env.DB, NOW);

    const clients = await env.DB.prepare("SELECT name FROM oauth_clients ORDER BY name").all<{ name: string }>();
    expect(clients.results.map((r) => r.name)).toEqual(["Kept", "New"]);
    expect(await count("oauth_grants")).toBe(1);
    const tokens = await env.DB.prepare("SELECT hash FROM oauth_tokens").all<{ hash: string }>();
    expect(tokens.results.map((r) => r.hash)).toEqual(["r1"]);

    // A password change sweeps grants from the old fingerprint as well.
    await sweepOAuth(env.DB, NOW, "new-fp");
    expect(await count("oauth_grants")).toBe(0);
    expect(await count("oauth_tokens")).toBe(0);
  });
});
