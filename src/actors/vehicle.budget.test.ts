import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { countingDatabase, countingStorage, type CountingStorage } from "../../test/counting";
import { FakeTesla, GLOBAL_HOST } from "../../test/fake-tesla";
import { charging, driving, parked } from "../../test/fixtures";
import { localDb, type LocalDb } from "../../test/local-db";
import { memoryStorage, type MemoryStorage } from "../../test/memory-storage";
import type { VehicleData } from "../core/tesla/wire";
import type { AppEnv } from "../platform/env";
import { VehicleActor } from "./vehicle";

/**
 * The Cloudflare quota budgets (clean-room-specs/_AMENDMENTS-5 E1–E5), held by
 * counting what each poll reads and writes through wrapped bindings. A car on
 * the cron's clock is evicted between polls, so its polls run on a fresh
 * object (and a fresh storage wrapper, so nothing kept in memory survives).
 */

const CAR = 1;
const EID = 10;
const NOW = 1_700_000_000_000;
const S = 1_000;
const MIN = 60_000;

let db: LocalDb;
let base: MemoryStorage;
let tesla: FakeTesla;
let fetchSpy: ReturnType<typeof spyOn>;
let rows: ReturnType<typeof countingDatabase>;
let vehicle: { id: number; vehicle_id: number; vin: string; state: string | null; data?: Record<string, unknown> };
let counted: CountingStorage;
let actor: VehicleActor;

function env(): AppEnv {
  const holder = {
    getAccessContext: async () => ({
      token: tesla.issueAccess("default"),
      apiHost: GLOBAL_HOST,
      expiresAt: Date.now() + 8 * 3_600_000,
    }),
    forceRefresh: async () => true,
  };
  return {
    DB: rows.db,
    ENCRYPTION_KEY: "test-key",
    NOMINATIM_HOST: "",
    ELEVATION_HOST: "",
    actors: { auth: () => holder, importer: () => ({ status: async () => null }) },
  } as unknown as AppEnv;
}

/** A new object for the car, as after an eviction. */
function freshObject(): void {
  counted = countingStorage(base);
  actor = new VehicleActor(counted.storage, env());
}

function at(ms: number): void {
  setSystemTime(new Date(NOW + ms));
}

function answer(v: VehicleData): void {
  vehicle.state = "online";
  vehicle.data = v as unknown as Record<string, unknown>;
}

/** Run one poll the way its clock would: the cron's `pollDue`, or the alarm. Returns what it cost. */
async function poll(via: "cron" | "alarm") {
  counted.reset();
  rows.reset();
  if (via === "alarm") await actor.alarm();
  else await actor.pollDue(CAR);
  return {
    reads: [...counted.count.reads],
    writes: [...counted.count.writes],
    rowsWritten: rows.count.written,
    writers: [...rows.count.writers],
  };
}

beforeEach(async () => {
  at(0);
  db = localDb(CAR);
  rows = countingDatabase(db.db);
  base = memoryStorage();
  tesla = new FakeTesla();
  vehicle = { id: EID, vehicle_id: 20, vin: `VIN${CAR}`, state: "online", data: parked({ at: NOW }) };
  tesla.addAccount("default", "refresh-1", [vehicle]);
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) =>
    tesla.fetch(input, init)) as never);
  freshObject();
  await counted.storage.put("carId", CAR);
});

afterEach(() => {
  fetchSpy.mockRestore();
  db.close();
  setSystemTime();
});

describe("a sleeping car, polled by the cron (a fresh object each minute)", () => {
  async function asleep() {
    vehicle.state = "asleep";
    await poll("alarm"); // records asleep
    at(10 * S);
    await poll("alarm"); // steady
    for (let m = 1; m <= 3; m++) {
      at(m * MIN + 10 * S);
      freshObject();
      await poll("cron");
    }
    at(4 * MIN + 10 * S);
    freshObject();
    return poll("cron");
  }

  it("E1, E2, E5: a steady poll reads at most 7 entries, writes at most 1, and no D1 row", async () => {
    const cost = await asleep();
    expect({ reads: cost.reads.length, writes: cost.writes.length, rows: cost.rowsWritten }).toEqual({
      reads: Math.min(cost.reads.length, 7),
      writes: Math.min(cost.writes.length, 1),
      rows: 0,
    });
    // Nothing found absent is read twice in one poll.
    expect(new Set(cost.reads).size).toBe(cost.reads.length);
  });

  it("E5: still no D1 row over half an hour of minutes", async () => {
    await asleep();
    let written = 0;
    for (let m = 5; m <= 35; m++) {
      at(m * MIN + 10 * S);
      freshObject();
      written += (await poll("cron")).rowsWritten;
    }
    expect(written).toBe(0);
    // And the car is still polled once a minute.
    expect(tesla.calls.length).toBeGreaterThanOrEqual(30);
  });
});

describe("a car awake on the alarm (the object stays resident)", () => {
  it("E1, E2: driving writes at most 3 entries a poll and reads at most 8", async () => {
    answer(parked({ at: NOW }));
    await poll("alarm");
    const costs = [];
    for (let i = 1; i <= 30; i++) {
      at(i * 2.5 * S);
      answer(driving({ at: NOW + i * 2.5 * S, odometer: 1000 + i * 0.01 }));
      costs.push(await poll("alarm"));
    }
    console.log("AWAKE", JSON.stringify(costs.slice(1).map((c) => [c.reads, c.writes])).slice(0, 1500));
    for (const cost of costs.slice(1)) {
      expect(cost.writes.length).toBeLessThanOrEqual(3);
      expect(cost.reads.length).toBeLessThanOrEqual(8);
    }
  });

  it("E1, E2: charging writes at most 3 entries a poll and reads at most 8", async () => {
    answer(parked({ at: NOW }));
    await poll("alarm");
    const costs = [];
    for (let i = 1; i <= 40; i++) {
      at(i * 20 * S);
      answer(charging({ at: NOW + i * 20 * S, chargerPower: 11, chargeEnergyAdded: i * 0.06 }));
      costs.push(await poll("alarm"));
    }
    console.log("AWAKE", JSON.stringify(costs.slice(1).map((c) => [c.reads, c.writes])).slice(0, 1500));
    for (const cost of costs.slice(1)) {
      expect(cost.writes.length).toBeLessThanOrEqual(3);
      expect(cost.reads.length).toBeLessThanOrEqual(8);
    }
  });
});

describe("stored state and the summary", () => {
  it("E3: the state stored on every poll stays under 512 bytes, even at its fullest", async () => {
    answer(driving({ at: NOW, odometer: 1000, tpms: { tpms_soft_warning_rl: true } }));
    await poll("alarm");
    expect(JSON.stringify(base.data.get("machine")).length).toBeLessThan(512);
    // Every field set, and a long write error.
    const store = (actor as unknown as { store: { rt: Record<string, unknown>; commit(): Promise<void> } }).store;
    store.rt.writeError = {
      message: "D1_ERROR: ".padEnd(400, "x"),
      count: 12_345,
      nextCarReadAt: NOW + 21 * MIN,
      nextCheckAt: NOW + MIN,
    };
    store.rt.errorShown = true;
    await store.commit();
    expect(JSON.stringify(base.data.get("machine")).length).toBeLessThan(512);
  });

  it("E4: a summary on a fresh object reads at most 4 entries", async () => {
    answer(parked({ at: NOW }));
    await poll("alarm");
    freshObject();
    counted.reset();
    const summary = await actor.getSummary();
    expect(summary?.state).toBe("online");
    expect(counted.count.reads.length).toBeLessThanOrEqual(4);
  });
});

describe("any poll", () => {
  it("E1: a fresh object reading an awake car in full reads at most 8 entries", async () => {
    answer(parked({ at: NOW }));
    await poll("alarm");
    at(15 * S);
    freshObject();
    answer(parked({ at: NOW + 15 * S }));
    const cost = await poll("alarm");
    expect(cost.reads.length).toBeLessThanOrEqual(8);
    expect(new Set(cost.reads).size).toBe(cost.reads.length);
  });
});
