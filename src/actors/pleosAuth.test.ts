import { describe, expect, it } from "bun:test";
import { encryptString } from "../core/crypto";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import { FAKE_PLEOS_CLIENT_ID, FAKE_PLEOS_SECRET, FakePleos } from "../../test/fake-pleos";
import { PleosAuthActor } from "./pleosAuth";

const KEY = "test-encryption-key";
const ACCOUNT = "pleos-test";

/** Just enough of `ActorStorage` for the token holder: a map. */
function memoryStorage(): ActorStorage {
  const data = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: (async (key: string, value: unknown) => {
      data.set(key, value);
    }) as ActorStorage["put"],
    delete: (async (key: string) => data.delete(key)) as ActorStorage["delete"],
    deleteAll: async () => data.clear(),
    list: async () => new Map(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  };
}

/** A database with the one key row, recording every write. */
async function keyDb(writes: string[]): Promise<AppEnv["DB"]> {
  const row = {
    brand: "hyundai",
    client_id: FAKE_PLEOS_CLIENT_ID,
    secret_enc: await encryptString(KEY, FAKE_PLEOS_SECRET),
    refused_at: null,
  };
  const statement = (sql: string) => {
    const s = {
      bind: () => s,
      first: async () => row,
      run: async () => {
        writes.push(sql);
        return {};
      },
    };
    return s;
  };
  return { prepare: statement } as unknown as AppEnv["DB"];
}

describe("PleosAuthActor", () => {
  it("leaves a key replaced while a token request was out alone, and hands out the new token", async () => {
    const fake = new FakePleos();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const writes: string[] = [];
    const env = { ENCRYPTION_KEY: KEY, DB: await keyDb(writes) } as unknown as AppEnv;
    const actor = new PleosAuthActor(memoryStorage(), env, (async (input: RequestInfo | URL, init?: RequestInit) => {
      await held;
      return fake.fetch(input, init);
    }) as typeof fetch);

    const asked = actor.token(ACCOUNT);
    // While Pleos is answering, the owner pastes the key again: the old one is revoked, the new token adopted.
    await new Promise((resolve) => setTimeout(resolve, 0));
    fake.revoke();
    await actor.adopt("adopted-token", Date.now() + 3_600_000);
    release();

    expect(await asked).toEqual({ ok: true, token: "adopted-token" });
    // The old request's refusal is about a key that is gone: the row the new key lives in is not marked refused.
    expect(writes).toEqual([]);
    expect(await actor.token(ACCOUNT)).toEqual({ ok: true, token: "adopted-token" });
  });

  it("marks only the key it read refused, and keeps a token adopted while it wrote that", async () => {
    const fake = new FakePleos();
    fake.revoke();
    const writes: { sql: string; params: unknown[] }[] = [];
    const row = {
      brand: "hyundai",
      client_id: FAKE_PLEOS_CLIENT_ID,
      secret_enc: await encryptString(KEY, FAKE_PLEOS_SECRET),
      refused_at: null,
    };
    /** The actor, for the database to call back into once it exists. */
    const owner: { actor?: PleosAuthActor } = {};
    const statement = (sql: string) => {
      let params: unknown[] = [];
      const s = {
        bind: (...values: unknown[]) => ((params = values), s),
        first: async () => row,
        run: async () => {
          writes.push({ sql, params });
          // The owner pastes a new key while the refusal is being written.
          await owner.actor!.adopt("adopted-token", Date.now() + 3_600_000);
          return {};
        },
      };
      return s;
    };
    const env = { ENCRYPTION_KEY: KEY, DB: { prepare: statement } } as unknown as AppEnv;
    const actor = new PleosAuthActor(memoryStorage(), env, fake.fetch as typeof fetch);
    owner.actor = actor;

    expect(await actor.token(ACCOUNT)).toEqual({ ok: true, token: "adopted-token" });
    expect(writes).toHaveLength(1);
    expect(writes[0]!.sql).toContain("AND secret_enc = ?");
    expect(writes[0]!.params).toContain(row.secret_enc);
  });
});
