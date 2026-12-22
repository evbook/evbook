import { afterEach, describe, expect, it, setSystemTime } from "bun:test";
import { decryptString, encryptString } from "../core/crypto";
import type { AppEnv } from "../platform/env";
import { AuthActor, DEAD_AFTER_REFUSALS, RETRY_AFTER_MS, type StoredAuth } from "./auth";
import { memoryStorage, type MemoryStorage } from "../../test/memory-storage";
import { CHINA_HOST, CHINA_ISSUER, FakeTesla, GLOBAL_HOST, GLOBAL_ISSUER, fakeJwt } from "../../test/fake-tesla";
import { until } from "../../test/until";

/**
 * The Tesla token holder against a fake Tesla (test/fake-tesla.ts): the edge
 * cases of clean-room-specs/M3 E1–E19. The kept `auth.test.ts` covers the
 * same holder with its own fetches.
 */

const KEY = "test-encryption-key";
const T0 = Date.UTC(2026, 10, 1, 12, 0, 0);
const GLOBAL_JWT = fakeJwt({ iss: "https://auth.tesla.com/oauth2/v3" });

/** A database that records the `tokens` mirror, or fails every write. */
function mirrorDb(fail = false) {
  const rows = new Map<number, { access_enc: string; refresh_enc: string; updated_at: number }>();
  const writes: string[] = [];
  return {
    rows,
    writes,
    prepare(sql: string) {
      return {
        bind: (...args: unknown[]) => ({
          run: async () => {
            writes.push(sql);
            if (fail) throw new Error("D1 is down");
            if (sql.includes("INTO tokens")) {
              const [access_enc, refresh_enc, updated_at] = args as [string, string, number];
              rows.set(1, { access_enc, refresh_enc, updated_at });
            }
            return {};
          },
        }),
      };
    },
  };
}

function setup(overrides: Partial<AppEnv> = {}, db = mirrorDb()) {
  const fake = new FakeTesla().addAccount("default", "refresh-pasted");
  const storage = memoryStorage();
  const env = { ENCRYPTION_KEY: KEY, TESLA_AUTH_ISSUER: "", TESLA_API_HOST: "", DB: db, ...overrides };
  const actor = new AuthActor(storage, env as unknown as AppEnv, fake.fetch);
  return { fake, storage, actor, db };
}

/** Plant a pair the fake will refresh, as a previous release would have stored it. */
async function plant(
  storage: MemoryStorage,
  fake: FakeTesla,
  fields: Partial<StoredAuth> & { refresh?: string } = {},
): Promise<StoredAuth> {
  const { refresh = fake.issueRefresh("default"), ...rest } = fields;
  const record: StoredAuth = {
    account: "default",
    accessEnc: await encryptString(KEY, fake.issueAccess("default")),
    refreshEnc: await encryptString(KEY, refresh),
    issuer: GLOBAL_ISSUER,
    expiresAt: Date.now() + 8 * 3600_000,
    lastRefreshAt: Date.now() - 3600_000,
    ...rest,
  };
  await storage.put("auth", record);
  return record;
}

function stored(storage: MemoryStorage): StoredAuth | undefined {
  return storage.data.get("auth") as StoredAuth | undefined;
}

afterEach(() => setSystemTime());

describe("sign-in: issuer and API host", () => {
  it("E1: a global token refreshes at Tesla's global issuer and reads from the global host", async () => {
    const { fake, actor } = setup();
    expect(await actor.signIn(GLOBAL_JWT, "refresh-pasted")).toEqual({ ok: true });
    expect(fake.tokenCalls().map((c) => c.url)).toEqual(["https://auth.tesla.com/oauth2/v3/token"]);
    expect((await actor.getAccessContext())?.apiHost).toBe(GLOBAL_HOST);
  });

  it("E2: a China token with a trailing slash refreshes in China and reads from China's host", async () => {
    const { fake, actor, storage } = setup();
    await actor.signIn(fakeJwt({ iss: "https://auth.tesla.cn/oauth2/v3/" }), "refresh-pasted");
    expect(fake.tokenCalls().map((c) => c.url)).toEqual(["https://auth.tesla.cn/oauth2/v3/token"]);
    expect(stored(storage)?.issuer).toBe(CHINA_ISSUER);
    expect((await actor.getAccessContext())?.apiHost).toBe(CHINA_HOST);
  });

  for (const access of ["not-a-jwt", "a"]) {
    it(`E3: access token ${JSON.stringify(access)} signs in at the global issuer`, async () => {
      const { fake, actor } = setup();
      expect(await actor.signIn(access, "refresh-pasted")).toEqual({ ok: true });
      expect(fake.tokenCalls().map((c) => c.url)).toEqual([`${GLOBAL_ISSUER}/token`]);
    });
  }

  it("E4: no foreign iss ever receives the refresh token", async () => {
    const claims: object[] = [
      { iss: "https://evil.example/oauth2/v3" },
      { iss: "https://auth.tesla.com.evil.example/oauth2/v3" },
      { iss: "https://evil.example.auth.tesla.com/oauth2/v3" },
      { iss: "https://auth.tesla.com@evil.example/oauth2/v3" },
      { iss: "https://auth.tesla.com:8443/oauth2/v3" },
      { iss: "http://auth.tesla.com/oauth2/v3" },
      { iss: "https://169.254.169.254/latest" },
      { iss: 42 },
      {},
    ];
    for (const claim of claims) {
      const { fake, actor } = setup();
      expect((await actor.signIn(fakeJwt(claim), "refresh-pasted")).ok).toBe(true);
      expect(fake.tokenCalls().map((c) => c.url)).toEqual([`${GLOBAL_ISSUER}/token`]);
    }
  });

  it("E5: TESLA_AUTH_ISSUER is followed as given; the API host stays global unless TESLA_API_HOST is set", async () => {
    const override = { TESLA_AUTH_ISSUER: "http://localhost:9099/oauth2/v3" };
    const { fake, actor } = setup(override);
    await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    expect(fake.tokenCalls().map((c) => c.url)).toEqual(["http://localhost:9099/oauth2/v3/token"]);
    expect((await actor.getAccessContext())?.apiHost).toBe(GLOBAL_HOST);

    const withHost = setup({ ...override, TESLA_API_HOST: "http://localhost:9098" });
    await withHost.actor.signIn(GLOBAL_JWT, "refresh-pasted");
    expect((await withHost.actor.getAccessContext())?.apiHost).toBe("http://localhost:9098");
  });

  it("E6: a stored foreign issuer is refreshed at the global one, which is then stored", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { issuer: "https://evil.example/oauth2/v3", expiresAt: Date.now() - 1000 });
    expect(await actor.forceRefresh()).toBe(true);
    expect(fake.tokenCalls().map((c) => c.url)).toEqual([`${GLOBAL_ISSUER}/token`]);
    expect(stored(storage)?.issuer).toBe(GLOBAL_ISSUER);
  });
});

describe("sign-in", () => {
  it("R16: stores the pair Tesla returned, never the pasted one, encrypted", async () => {
    const { fake, actor, storage } = setup();
    await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    const record = stored(storage)!;
    const access = await decryptString(KEY, record.accessEnc);
    const refresh = await decryptString(KEY, record.refreshEnc);
    expect(access).toStartWith("access-default-");
    expect(refresh).toStartWith("refresh-default-");
    expect(refresh).not.toBe("refresh-pasted");
    // Nothing in storage carries a token in the clear.
    expect(JSON.stringify([...storage.data])).not.toContain(access);
    expect(JSON.stringify([...storage.data])).not.toContain(refresh);
    expect((await actor.getAccessContext())?.token).toBe(access);
    expect(fake.unexpected).toEqual([]);
  });

  it("E7: clears a last error left by an earlier failed refresh", async () => {
    const { actor, storage } = setup();
    await storage.put({ lastError: "token refresh timed out", failures: 3 });
    expect((await actor.signIn(GLOBAL_JWT, "refresh-pasted")).ok).toBe(true);
    expect((await actor.status()).lastError).toBeNull();
    expect(storage.data.get("failures")).toBe(0);
  });

  it("E11: refused tokens: not ok, says so, and nothing is stored", async () => {
    const { fake, actor, storage } = setup();
    fake.failNext("/token", 401, '{"error":"invalid_grant"}');
    const result = await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("refused");
    expect(storage.data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it("E11: a 400 is a refusal too", async () => {
    const { fake, actor } = setup();
    fake.failNext("/token", 400, '{"error":"invalid_request"}');
    expect((await actor.signIn(GLOBAL_JWT, "refresh-pasted")).error).toContain("refused");
  });

  it("E12: a 503 says the check failed, not that the tokens were refused", async () => {
    const { fake, actor, storage } = setup();
    fake.failNext("/token", 503, "Service Unavailable");
    const result = await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    expect(result.ok).toBe(false);
    expect(result.error).toContain("Could not check");
    expect(result.error).toContain("503");
    expect(result.error).not.toContain("refused");
    expect(storage.data.size).toBe(0);
  });

  it("E12: a timeout or a network failure says the check failed too", async () => {
    for (const error of [new DOMException("The operation timed out", "TimeoutError"), new TypeError("fetch failed")]) {
      const storage = memoryStorage();
      const actor = new AuthActor(
        storage,
        { ENCRYPTION_KEY: KEY, DB: mirrorDb() } as unknown as AppEnv,
        (async () => {
          throw error;
        }) as unknown as typeof fetch,
      );
      const result = await actor.signIn(GLOBAL_JWT, "r");
      expect(result.ok).toBe(false);
      expect(result.error).toContain("Could not check");
      expect(storage.data.size).toBe(0);
    }
  });

  it("a failed sign-in leaves a stored pair as it was", async () => {
    const { fake, actor, storage } = setup();
    const before = await plant(storage, fake);
    fake.failNext("/token", 401);
    expect((await actor.signIn(GLOBAL_JWT, "x")).ok).toBe(false);
    expect(stored(storage)).toEqual(before);
  });

  it("E15: expires_in 28 800 → expiry in 8 h, next refresh in 6 h", async () => {
    setSystemTime(new Date(T0));
    const { actor, storage } = setup();
    await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    expect(stored(storage)).toMatchObject({ expiresAt: T0 + 8 * 3600_000, lastRefreshAt: T0 });
    expect(await storage.getAlarm()).toBe(T0 + 6 * 3600_000);
    expect(await actor.status()).toEqual({
      signedIn: true,
      expiresAt: T0 + 8 * 3600_000,
      lastRefreshAt: T0,
      lastError: null,
    });
  });
});

describe("sign-out and status", () => {
  it("R17: sign-out removes everything stored and the alarm", async () => {
    const { actor, storage } = setup();
    await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    await storage.put("lastError", "x");
    await actor.signOut();
    expect(storage.data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
    expect(await actor.status()).toEqual({ signedIn: false, expiresAt: null, lastRefreshAt: null, lastError: null });
    expect(await actor.getAccessContext()).toBeNull();
    expect(await actor.forceRefresh()).toBe(false);
  });

  it("R18: reads a record stored by the previous release as it is", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake);
    await storage.put("lastError", "token refresh timed out");
    expect(await actor.status()).toEqual({
      signedIn: true,
      expiresAt: record.expiresAt,
      lastRefreshAt: record.lastRefreshAt,
      lastError: "token refresh timed out",
    });
  });

  it("treats a stored value that is not a pair as signed out", async () => {
    const { actor, storage, fake } = setup();
    await storage.put("auth", { accessEnc: 1, refreshEnc: null });
    expect((await actor.status()).signedIn).toBe(false);
    expect(await actor.getAccessContext()).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});

describe("token context", () => {
  it("E18: a token valid for 2 more minutes is handed out without a refresh", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake, { expiresAt: Date.now() + 120_000 });
    const context = await actor.getAccessContext();
    expect(context).toEqual({
      token: await decryptString(KEY, record.accessEnc),
      apiHost: GLOBAL_HOST,
      expiresAt: record.expiresAt,
    });
    expect(fake.tokenCalls()).toHaveLength(0);
  });

  it("E18: a token valid for 30 s is refreshed first", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake, { expiresAt: Date.now() + 30_000 });
    const context = await actor.getAccessContext();
    expect(fake.tokenCalls()).toHaveLength(1);
    expect(context?.token).not.toBe(await decryptString(KEY, record.accessEnc));
    expect(context?.expiresAt).toBe(stored(storage)!.expiresAt);
    expect(context!.expiresAt - Date.now()).toBeGreaterThan(8 * 3600_000 - 5000);
  });

  it("R19: none when the refresh of an expiring token fails", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() + 30_000 });
    fake.failNext("/token", 503);
    expect(await actor.getAccessContext()).toBeNull();
    expect(stored(storage)).toBeDefined();
  });

  it("E8: two contexts and a forced refresh at once send one token request", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    const [a, b, forced] = await Promise.all([
      actor.getAccessContext(),
      actor.getAccessContext(),
      actor.forceRefresh(),
    ]);
    expect(fake.tokenCalls()).toHaveLength(1);
    const fresh = await decryptString(KEY, stored(storage)!.accessEnc);
    expect([a?.token, b?.token, forced]).toEqual([fresh, fresh, true]);
  });

  it("R25: calls made during a refresh share it, the alarm included", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake);
    const release = fake.holdNext("/token");
    const forced = actor.forceRefresh();
    await until(() => fake.tokenCalls().length === 1);
    const others = Promise.all([actor.getAccessContext(), actor.alarm(), actor.forceRefresh()]);
    release();
    const [context, , again] = await others;
    expect(await forced).toBe(true);
    expect(again).toBe(true);
    expect(fake.tokenCalls()).toHaveLength(1);
    expect(context?.token).toBe(await decryptString(KEY, stored(storage)!.accessEnc));
  });

  it("R25: a refresh token is never sent twice, even when Tesla's answer is slow", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    const release = fake.holdNext("/token");
    const first = actor.getAccessContext();
    await until(() => fake.tokenCalls().length === 1);
    const second = actor.getAccessContext();
    release();
    await Promise.all([first, second]);
    const sent = fake.tokenCalls().map((c) => (JSON.parse(c.body) as { refresh_token: string }).refresh_token);
    expect(new Set(sent).size).toBe(sent.length);
    expect(sent).toHaveLength(1);
  });
});

describe("refresh while the owner acts (R26)", () => {
  it("E9: a sign-out during a refresh wins: false, nothing stored, no alarm", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    const release = fake.holdNext("/token");
    const forced = actor.forceRefresh();
    await until(() => fake.tokenCalls().length === 1);
    await actor.signOut();
    release();
    expect(await forced).toBe(false);
    expect(storage.data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it("E9: a failed refresh that lands after a sign-out counts nothing", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    fake.failNext("/token", 401);
    const release = fake.holdNext("/token");
    const forced = actor.forceRefresh();
    await until(() => fake.tokenCalls().length === 1);
    await actor.signOut();
    release();
    expect(await forced).toBe(false);
    expect(storage.data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });

  it("E10: a sign-in during a refresh keeps exactly the signed-in pair", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    const release = fake.holdNext("/token");
    const forced = actor.forceRefresh();
    await until(() => fake.tokenCalls().length === 1);
    expect((await actor.signIn(GLOBAL_JWT, "refresh-pasted")).ok).toBe(true);
    const signedIn = structuredClone(stored(storage));
    const alarm = await storage.getAlarm();
    release();
    // The caller gets the pair stored now: the signed-in one.
    expect(await forced).toBe(true);
    expect(stored(storage)).toEqual(signedIn);
    expect(await storage.getAlarm()).toBe(alarm);
  });
});

describe("failed refreshes", () => {
  it("E13: five refusals in a row drop the pair; the first four keep it and retry in 5 min", async () => {
    setSystemTime(new Date(T0));
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake);
    fake.revoke("default");
    for (let i = 1; i < DEAD_AFTER_REFUSALS; i++) {
      await actor.alarm();
      expect(stored(storage)).toEqual(record);
      expect(await storage.getAlarm()).toBe(T0 + RETRY_AFTER_MS);
      expect(storage.data.get("failures")).toBe(i);
      expect((await actor.status()).lastError).toBe("Tesla refused the refresh token");
    }
    await actor.alarm();
    expect(stored(storage)).toBeUndefined();
    expect(await storage.getAlarm()).toBeNull();
    const status = await actor.status();
    expect(status.signedIn).toBe(false);
    expect(status.lastError).toContain("sign in again");
    expect(fake.tokenCalls()).toHaveLength(DEAD_AFTER_REFUSALS);
  });

  it("E14: five timeouts in a row keep the pair and retry in 5 min", async () => {
    setSystemTime(new Date(T0));
    const storage = memoryStorage();
    const fake = new FakeTesla().addAccount("default", "x");
    const record = await plant(storage, fake);
    let calls = 0;
    const actor = new AuthActor(
      storage,
      { ENCRYPTION_KEY: KEY, DB: mirrorDb() } as unknown as AppEnv,
      (async () => {
        calls++;
        throw new DOMException("The operation timed out", "TimeoutError");
      }) as unknown as typeof fetch,
    );
    for (let i = 1; i <= 5; i++) {
      expect(await actor.forceRefresh()).toBe(false);
      expect(stored(storage)).toEqual(record);
      expect(await storage.getAlarm()).toBe(T0 + RETRY_AFTER_MS);
    }
    expect(calls).toBe(5);
    expect(storage.data.get("failures")).toBe(5);
    expect(await actor.status()).toMatchObject({ signedIn: true, lastError: "token refresh timed out" });
  });

  it("E14: a 504 from the token endpoint is a timeout too, and keeps the pair", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake);
    for (let i = 0; i < 6; i++) fake.failNext("/token", 504);
    for (let i = 0; i < 6; i++) await actor.alarm();
    expect(stored(storage)).toEqual(record);
  });

  it("R21: transient failures never drop the pair, and break a run of refusals", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake);
    const answers = [401, 401, 401, 401, 503, 401, 401, 401, 401];
    for (const status of answers) fake.failNext("/token", status);
    for (const _ of answers) await actor.alarm();
    expect(stored(storage)).toEqual(record);
    expect(storage.data.get("failures")).toBe(answers.length);
  });

  it("R21: the last error names the failure, never a token or Tesla's body", async () => {
    const { fake, actor, storage } = setup();
    const record = await plant(storage, fake);
    const refresh = await decryptString(KEY, record.refreshEnc);
    fake.failNext("/token", 500, `{"error":"bad token ${refresh}"}`);
    await actor.alarm();
    const lastError = (await actor.status()).lastError!;
    expect(lastError).toBe("token refresh failed (HTTP 500)");
    expect(lastError).not.toContain(refresh);
  });

  it("a successful refresh clears the failure record", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake);
    await storage.put({ failures: 4, refusals: 4, lastError: "Tesla refused the refresh token" });
    expect(await actor.forceRefresh()).toBe(true);
    expect(storage.data.get("failures")).toBe(0);
    expect(storage.data.get("refusals")).toBe(0);
    expect((await actor.status()).lastError).toBeNull();
  });
});

describe("alarm (R24)", () => {
  it("E19: an alarm left by the previous release refreshes a stored pair once", async () => {
    setSystemTime(new Date(T0));
    const { fake, actor, storage } = setup();
    await plant(storage, fake);
    await actor.alarm();
    expect(fake.tokenCalls()).toHaveLength(1);
    expect(stored(storage)!.lastRefreshAt).toBe(T0);
    expect(await storage.getAlarm()).toBe(T0 + 6 * 3600_000);
  });

  it("E19: an alarm with no pair stored does nothing", async () => {
    const { fake, actor, storage } = setup();
    await actor.alarm();
    expect(fake.calls).toEqual([]);
    expect(storage.data.size).toBe(0);
    expect(await storage.getAlarm()).toBeNull();
  });
});

describe("stored record and database mirror", () => {
  it("keeps writing the previous release's record shape", async () => {
    setSystemTime(new Date(T0));
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { issuer: CHINA_ISSUER });
    await actor.forceRefresh();
    const record = stored(storage)!;
    expect(Object.keys(record).sort()).toEqual(
      ["account", "accessEnc", "expiresAt", "issuer", "lastRefreshAt", "refreshEnc"].sort(),
    );
    expect(record).toMatchObject({ account: "default", issuer: CHINA_ISSUER, lastRefreshAt: T0 });
  });

  it("E16: a record without an account is the default account's: refreshed and mirrored", async () => {
    setSystemTime(new Date(T0));
    const { fake, actor, storage, db } = setup();
    const record = await plant(storage, fake);
    delete (record as Partial<StoredAuth>).account;
    await storage.put("auth", record);
    expect(await actor.forceRefresh()).toBe(true);
    const now = stored(storage)!;
    expect(now.account).toBeUndefined();
    expect(db.rows.get(1)).toEqual({ access_enc: now.accessEnc, refresh_enc: now.refreshEnc, updated_at: T0 });
  });

  it("R22: the default account's sign-in is mirrored to tokens row 1", async () => {
    setSystemTime(new Date(T0));
    const { actor, storage, db } = setup();
    await actor.signIn(GLOBAL_JWT, "refresh-pasted");
    const record = stored(storage)!;
    expect(record.account).toBe("default");
    expect(db.rows.get(1)).toEqual({ access_enc: record.accessEnc, refresh_enc: record.refreshEnc, updated_at: T0 });
  });

  it("E17: a second account's pair stays in its own holder, never in tokens", async () => {
    const db = mirrorDb();
    const { actor: first } = setup({}, db);
    await first.signIn(GLOBAL_JWT, "refresh-pasted");
    const before = structuredClone(db.rows.get(1));

    const fake = new FakeTesla().addAccount("tesla-abc", "refresh-abc");
    const storage = memoryStorage();
    const second = new AuthActor(
      storage,
      { ENCRYPTION_KEY: KEY, TESLA_AUTH_ISSUER: "", DB: db } as unknown as AppEnv,
      fake.fetch,
    );
    expect(await second.signIn(GLOBAL_JWT, "refresh-abc", "tesla-abc")).toEqual({ ok: true });
    expect(stored(storage)?.account).toBe("tesla-abc");
    await second.forceRefresh();
    expect(db.rows.size).toBe(1);
    expect(db.rows.get(1)).toEqual(before);
  });

  it("R22: a failed mirror write is ignored", async () => {
    const db = mirrorDb(true);
    const { actor, storage } = setup({}, db);
    expect(await actor.signIn(GLOBAL_JWT, "refresh-pasted")).toEqual({ ok: true });
    expect(db.writes).toHaveLength(1);
    expect(stored(storage)).toBeDefined();
    expect(await actor.forceRefresh()).toBe(true);
  });
});

describe("tokens the key cannot decrypt", () => {
  it("sends nothing to Tesla, says why, and a new sign-in fixes it", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { expiresAt: Date.now() });
    const unreadable = {
      ...stored(storage)!,
      accessEnc: await encryptString("another-key", "a"),
      refreshEnc: await encryptString("another-key", "r"),
    };
    await storage.put("auth", unreadable);
    await storage.setAlarm(Date.now() + 1000);
    expect(await actor.getAccessContext()).toBeNull();
    expect(await actor.forceRefresh()).toBe(false);
    await actor.alarm();
    expect(fake.calls).toEqual([]);
    expect((await actor.status()).lastError).toContain("cannot be decrypted");
    expect(await storage.getAlarm()).toBeNull();

    expect(await actor.signIn(GLOBAL_JWT, "refresh-pasted")).toEqual({ ok: true });
    expect((await actor.getAccessContext())?.token).toStartWith("access-default-");
    expect((await actor.status()).lastError).toBeNull();
  });

  it("a valid refresh token with an unreadable access token is not handed out", async () => {
    const { fake, actor, storage } = setup();
    await plant(storage, fake, { accessEnc: await encryptString("another-key", "a") });
    expect(await actor.getAccessContext()).toBeNull();
    expect(fake.calls).toEqual([]);
  });
});
