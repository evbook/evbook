import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearDurableObject, clearTables } from "../../test/db";
import { authed, login } from "../../test/http";

/**
 * Signing a Tesla account in through the route, against a Tesla whose token
 * endpoint answers as each spec says (clean-room-specs/M3 E11, E12, E17).
 */

/** The token endpoint answers `status` (a fresh pair on 200); the account has no cars. */
function tesla(status: number) {
  let issued = 0;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.endsWith("/token")) {
      if (status !== 200) return new Response('{"error":"invalid_grant"}', { status });
      issued++;
      return Response.json({
        access_token: `access-${issued}`,
        refresh_token: `refresh-${issued}`,
        expires_in: 28_800,
      });
    }
    if (url.includes("/api/1/products")) return Response.json({ response: [] });
    throw new Error(`unexpected request to ${url}`);
  });
}

async function accountRows(): Promise<string[]> {
  const rows = await env.DB.prepare("SELECT name FROM accounts WHERE provider = 'tesla'").all<{ name: string }>();
  return rows.results.map((row) => row.name);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await clearDurableObject(() => env.AUTH_DO.getByName("default"));
  await clearTables("accounts", "tokens");
});

afterEach(async () => {
  for (const name of await accountRows()) await clearDurableObject(() => env.AUTH_DO.getByName(name));
  await clearDurableObject(() => env.AUTH_DO.getByName("default"));
  vi.restoreAllMocks();
});

const post = (cookie: string, body: Record<string, string>) =>
  authed(cookie, "/api/v1/accounts/tesla", { method: "POST", body: JSON.stringify(body) });

describe("Tesla sign-in route", () => {
  it("E11: tokens Tesla refuses answer 422 saying so, and add no account", async () => {
    const cookie = await login();
    tesla(401);
    const first = await post(cookie, { access: "a", refresh: "refresh-0" });
    expect(first.status).toBe(422);
    expect(((await first.json()) as { message: string }).message).toContain("refused");
    expect((await env.AUTH_DO.getByName("default").status()).signedIn).toBe(false);

    // With the original account connected, a refused second account adds no row either.
    vi.restoreAllMocks();
    tesla(200);
    expect((await post(cookie, { access: "a", refresh: "refresh-0" })).status).toBe(200);
    vi.restoreAllMocks();
    tesla(401);
    const second = await post(cookie, { access: "a", refresh: "refresh-x" });
    expect(second.status).toBe(422);
    expect(await accountRows()).toEqual([]);
  });

  it("E12: a token endpoint that is down answers 422 saying the check failed", async () => {
    const cookie = await login();
    tesla(503);
    const res = await post(cookie, { access: "a", refresh: "refresh-0" });
    expect(res.status).toBe(422);
    const message = ((await res.json()) as { message: string }).message;
    expect(message).toContain("Could not check");
    expect(message).not.toContain("refused");
  });

  it("E17: a second account keeps its own pair; tokens holds only the original account's", async () => {
    const cookie = await login();
    tesla(200);
    expect((await post(cookie, { access: "a", refresh: "refresh-0" })).status).toBe(200);
    const second = await post(cookie, { access: "a", refresh: "refresh-x", label: "Work" });
    const name = ((await second.json()) as { account: string }).account;
    expect(name).toMatch(/^tesla-/);

    const recordOf = (account: string) =>
      runInDurableObject(env.AUTH_DO.getByName(account), (_instance, state) =>
        state.storage.get<{ account?: string; refreshEnc: string }>("auth"),
      );
    const original = await recordOf("default");
    const added = await recordOf(name);
    expect(added?.account).toBe(name);
    const rows = await env.DB.prepare("SELECT id, refresh_enc FROM tokens").all<{ id: number; refresh_enc: string }>();
    expect(rows.results).toEqual([{ id: 1, refresh_enc: original!.refreshEnc }]);
  });
});
