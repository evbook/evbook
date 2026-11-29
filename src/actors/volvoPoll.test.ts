import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import { pathOf, type Endpoint } from "../core/volvo/api";
import { ORDER } from "../core/volvo/pace";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import { FAKE_API_HOST, FAKE_CLIENT, FAKE_VIN, FakeVolvo, ex30 } from "../../test/fake-volvo";
import type { PolledCar } from "./providerPoll";
import { VolvoPoller } from "./volvoPoll";

const CAR: PolledCar = { id: 1, vin: FAKE_VIN, eid: null, account: "volvo" };

/** Just enough of `ActorStorage` for the poller: a map. */
function memoryStorage(): ActorStorage {
  const data = new Map<string, unknown>();
  return {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: (async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
    }) as ActorStorage["put"],
    delete: (async (keyOrKeys: string | string[]) =>
      typeof keyOrKeys === "string"
        ? data.delete(keyOrKeys)
        : keyOrKeys.filter((k) => data.delete(k)).length) as ActorStorage["delete"],
    deleteAll: async () => data.clear(),
    list: async () => new Map(),
    getAlarm: async () => null,
    setAlarm: async () => {},
    deleteAlarm: async () => {},
  };
}

/**
 * The few statements the poller sends D1: the count of Volvo cars sharing the
 * key, a raw answer kept per endpoint, and the car's details. Every one is
 * recorded, so a spec can see what was kept.
 */
function recordingDb() {
  const statements: { sql: string; args: unknown[] }[] = [];
  let nextId = 0;
  const db = {
    statements,
    prepare(sql: string) {
      const statement = {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          statement.args = args;
          return statement;
        },
        async first() {
          statements.push({ sql, args: statement.args });
          if (sql.includes("COUNT(*)")) return { n: 1 };
          if (sql.includes("RETURNING id")) return { id: ++nextId };
          return null;
        },
        async run() {
          statements.push({ sql, args: statement.args });
          return { meta: { changes: 1 } };
        },
      };
      return statement;
    },
  };
  return db;
}

let fake: FakeVolvo;

function poller() {
  const db = recordingDb();
  const volvo = {
    getAccessContext: async () => ({
      token: fake.mint(),
      apiKey: FAKE_CLIENT.apiKey,
      apiHost: FAKE_API_HOST,
      expiresAt: Date.now() + 30 * 60_000,
    }),
    forceRefresh: async () => true,
  };
  const env = { ENCRYPTION_KEY: "test-encryption-key", DB: db, actors: { volvo: () => volvo } } as unknown as AppEnv;
  return { poller: new VolvoPoller(memoryStorage(), env, fake.fetch), db };
}

/** The endpoints whose answers were kept, in the order they were stored. */
function kept(db: ReturnType<typeof recordingDb>): string[] {
  return db.statements.filter((s) => s.sql.startsWith("INSERT INTO provider_snapshots")).map((s) => String(s.args[2]));
}

beforeEach(() => {
  fake = new FakeVolvo(ex30({ soc: 62 }));
  // Volvo's refusal text is logged; keep the run quiet.
  spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("VolvoPoller.pass", () => {
  it("reads every endpoint on its first pass, keeps each answer, and hands on the car", async () => {
    const { poller: p, db } = poller();
    const before = Date.now();
    const result = await p.pass(CAR);

    expect(fake.calls).toEqual(ORDER.map((endpoint) => `GET ${pathOf(endpoint, FAKE_VIN)}`));
    expect(kept(db)).toEqual([...ORDER]);
    // The details name the car, as a model and year.
    const details = db.statements.find((s) => s.sql.startsWith("UPDATE cars SET model"));
    expect(details?.args.slice(0, 2)).toEqual(["EX30", "EX30 (2024)"]);

    if (result.kind !== "event") throw new Error(`expected an event, got ${result.kind}`);
    expect(result.data.vin).toBe(FAKE_VIN);
    expect(result.data.charge_state?.battery_level).toBe(62);
    expect(result.data.drive_state?.latitude).toBe(52.52);
    expect(result.data.drive_state?.shift_state).toBe("P");
    // Parked: the next pass is at least a minute away, never sooner.
    expect(result.nextAt).toBeGreaterThanOrEqual(before + 60_000);
  });

  it("stops at a 429 part way through, still hands on what it read, and waits the car out", async () => {
    // The third call of the pass, after the battery and the engine status.
    fake.failures.push({
      match: "/odometer",
      status: 429,
      body: JSON.stringify({ message: "Rate limit is exceeded" }),
      headers: { "retry-after": "7" },
    });
    const { poller: p, db } = poller();
    const before = Date.now();
    const result = await p.pass(CAR);

    const asked: Endpoint[] = ["energy-state", "engine-status", "odometer"];
    expect(fake.calls).toEqual(asked.map((endpoint) => `GET ${pathOf(endpoint, FAKE_VIN)}`));
    expect(kept(db)).toEqual(["energy-state", "engine-status"]);

    if (result.kind !== "event") throw new Error(`expected an event, got ${result.kind}`);
    expect(result.data.charge_state?.battery_level).toBe(62);
    expect(result.nextAt).toBeGreaterThanOrEqual(before + 7_000);

    // The next pass inside the wait asks Volvo nothing and waits out the rest of it.
    const calls = fake.calls.length;
    const next = await p.pass(CAR);
    if (next.kind !== "wait") throw new Error(`expected a wait, got ${next.kind}`);
    expect(next.untilMs).toBeGreaterThan(0);
    expect(next.untilMs).toBeLessThanOrEqual(7_000);
    // And says why: the rate limit, not a bare "Paused".
    expect(next.error).toBe("Rate limited by Volvo");
    expect(fake.calls.length).toBe(calls);
  });
});
