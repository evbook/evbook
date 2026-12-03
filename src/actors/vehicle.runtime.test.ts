import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { FakeTesla, GLOBAL_HOST } from "../../test/fake-tesla";
import { charging, driving, parked } from "../../test/fixtures";
import { localDb, type LocalDb } from "../../test/local-db";
import { memoryStorage, type MemoryStorage } from "../../test/memory-storage";
import { MACHINE_STATE_KEY, freshState, type MachineState } from "../core/machine/state";
import { createCharge, createPosition } from "../core/tesla/payload";
import { VehicleData } from "../core/tesla/wire";
import { closeAbandonedSessions } from "../db/repair";
import { Repo } from "../db/repo";
import type { AppEnv } from "../platform/env";
import { VehicleActor } from "./vehicle";
import { readStoredRecord } from "./vehicleStore";

/**
 * The vehicle runtime against clean-room-specs/M6 R1–R17, R44–R45 and the
 * upgrade and cold-start cases of M5: the real actor over memory storage, the
 * Node SQLite adapter and the fake Owner API. Test names carry the spec's
 * edge-case ids (M5 ones say so).
 */

const CAR = 1;
const EID = 10;
const NOW = 1_700_000_000_000;
const S = 1_000;
const MIN = 60_000;

let db: LocalDb;
let storage: MemoryStorage;
let tesla: FakeTesla;
let fetchSpy: ReturnType<typeof spyOn>;
let actor: VehicleActor;
let vehicle: { id: number; vehicle_id: number; vin: string; state: string | null; data?: Record<string, unknown> };
let importing: boolean;
/** While set, the database refuses every write but the runtime's own deadline (M6 E50). */
let refuseWrites = false;
/** With `refuseWrites`, also refuse the runtime's own deadline for the cron (M6 E51). */
let refuseSchedule = false;
/** When the database first refused a write since the flags were last set. */
let firstRefusalAt: number | null = null;
/** Vary the refusal's text each time (review H3), and refuse reads of the car's settings too. */
let varyRefusals = false;
let refuseReads = false;
/** Refuse only writes to these tables (F1, M6 E59, E61). */
let refuseTables: RegExp | null = null;
/**
 * Refuse every statement that would change a row, the cron's deadline
 * included, while statements that change none go through (M6 E58): each is
 * run in a savepoint and undone, and refused, if it changed anything.
 */
let refuseRows = false;
let refusals = 0;

const WRITES = /^\s*(INSERT|UPDATE|DELETE|WITH)/i;

/** Why the database refuses `sql` now, or null. */
function refusal(sql: string): string | null {
  if (refuseWrites && WRITES.test(sql) && (refuseSchedule || !sql.includes("next_due_at"))) {
    return varyRefusals ? `D1_ERROR: refusal number ${refusals + 1}` : "D1_ERROR: database is read-only";
  }
  if (refuseTables && WRITES.test(sql) && refuseTables.test(sql)) return "D1_ERROR: table refused the write";
  return null;
}

function refuse(message: string): never {
  firstRefusalAt ??= Date.now();
  refusals++;
  throw new Error(message);
}

/**
 * The local database, refusing writes on request. As on D1, a statement is
 * refused when it runs, not when it is prepared.
 */
function refusing(local: LocalDb): LocalDb["db"] {
  const real = local.db;
  const INNER = Symbol("inner");
  const SQL = Symbol("sql");
  const totalChanges = () => (local.sqlite.prepare("SELECT total_changes() AS t").get() as { t: number }).t;
  /** Run `fn` in a savepoint; refuse, undoing it, if it changed a row. */
  const unlessRows = async <T>(fn: () => Promise<T>): Promise<T> => {
    local.sqlite.exec("SAVEPOINT refuse_rows");
    const before = totalChanges();
    try {
      const result = await fn();
      if (totalChanges() > before) {
        local.sqlite.exec("ROLLBACK TO refuse_rows");
        local.sqlite.exec("RELEASE refuse_rows");
        refuse("D1_ERROR: no row may be written");
      }
      local.sqlite.exec("RELEASE refuse_rows");
      return result;
    } catch (error) {
      if (local.sqlite.isTransaction) {
        local.sqlite.exec("ROLLBACK TO refuse_rows");
        local.sqlite.exec("RELEASE refuse_rows");
      }
      throw error;
    }
  };
  const execute = <T>(sql: string, fn: () => Promise<T>): Promise<T> => {
    const why = refusal(sql);
    if (why) return Promise.resolve().then(() => refuse(why));
    if (refuseReads && /FROM car_settings|SELECT eid, vin/.test(sql)) {
      return Promise.reject(new Error(`D1_ERROR: read refused ${++refusals}`));
    }
    return refuseRows && WRITES.test(sql) ? unlessRows(fn) : fn();
  };
  type Statement = ReturnType<LocalDb["db"]["prepare"]>;
  const wrap = (statement: Statement, sql: string): Statement =>
    ({
      [INNER]: statement,
      [SQL]: sql,
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: (column?: string) =>
        execute(sql, () => (column === undefined ? statement.first() : statement.first(column))),
      all: () => execute(sql, () => statement.all()),
      run: () => execute(sql, () => statement.run()),
      raw: (...args: unknown[]) => (statement as unknown as { raw: (...a: unknown[]) => unknown }).raw(...args),
    }) as unknown as Statement;
  return {
    prepare: (sql: string) => wrap(real.prepare(sql), sql),
    batch: async (statements) => {
      const sqls = statements.map((s) => (s as unknown as Record<symbol, string>)[SQL] ?? "");
      const inner = statements.map((s) => (s as unknown as Record<symbol, Statement>)[INNER] ?? s);
      for (const sql of sqls) {
        const why = refusal(sql);
        if (why) refuse(why);
      }
      if (!refuseRows || !sqls.some((sql) => WRITES.test(sql))) return real.batch(inner);
      // Atomic, as a D1 batch is: all of it undone if any of it changed a row.
      return unlessRows(async () => {
        const results = [];
        for (const statement of inner) results.push(await statement.all());
        return results as never;
      });
    },
  };
}
let clock: number;

function setup(provider = "tesla"): void {
  db = localDb(CAR, { provider, eid: provider === "tesla" ? EID : null });
  storage = memoryStorage();
  tesla = new FakeTesla();
  vehicle = { id: EID, vehicle_id: 20, vin: `VIN${CAR}`, state: "online", data: parked({ at: clock }) };
  tesla.addAccount("default", "refresh-1", [vehicle]);
  importing = false;
  const holder = {
    getAccessContext: async () => ({
      token: tesla.issueAccess("default"),
      apiHost: GLOBAL_HOST,
      expiresAt: Date.now() + 8 * 3_600_000,
    }),
    forceRefresh: async () => true,
  };
  refuseWrites = false;
  refuseSchedule = false;
  firstRefusalAt = null;
  varyRefusals = false;
  refuseReads = false;
  refuseTables = null;
  refuseRows = false;
  refusals = 0;
  const env = {
    DB: refusing(db),
    ENCRYPTION_KEY: "test-key",
    NOMINATIM_HOST: "",
    ELEVATION_HOST: "",
    actors: {
      auth: () => holder,
      importer: () => ({ status: async () => (importing ? { phase: "importing", carId: CAR } : null) }),
    },
  };
  actorEnv = env as unknown as AppEnv;
  actor = new VehicleActor(storage, actorEnv);
}

let actorEnv: AppEnv;

/** A new object for the car on the same storage, as after an eviction. */
function renewActor(): void {
  actor = new VehicleActor(storage, actorEnv);
}

beforeEach(async () => {
  clock = NOW;
  setSystemTime(new Date(clock));
  setup();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(((input: RequestInfo | URL, init?: RequestInit) =>
    tesla.fetch(input, init)) as never);
  await storage.put("carId", CAR);
});

afterEach(() => {
  fetchSpy.mockRestore();
  db.close();
  setSystemTime();
});

/** Move the wall clock to `NOW + ms`. */
function at(ms: number): number {
  clock = NOW + ms;
  setSystemTime(new Date(clock));
  return clock;
}

/** The car answers with this reading (and is online). */
function answer(v: VehicleData): void {
  vehicle.state = "online";
  vehicle.data = v as unknown as Record<string, unknown>;
}

const tick = () => actor.alarm();
/** The machine's state as stored: the record (vehicleStore.ts) with its reading, or a planted whole state. */
const state = async () => readStoredRecord(storage.data.get(MACHINE_STATE_KEY), storage.data.get("reading")).machine!;
/** The write-error count as stored in the record; 0 without one. */
const writeErrorCount = () => readStoredRecord(storage.data.get(MACHINE_STATE_KEY), null).rt.writeError?.count ?? 0;
/** When the runtime will poll next: its alarm, or the cron's next run for a deadline already due. */
const nextPollAt = () => {
  const alarm = storage.alarm();
  if (alarm !== null) return alarm;
  const due = storage.data.get("nextDueAt") as number | undefined;
  return due !== undefined && due > Date.now() ? due : Date.now() + MIN;
};
const label = async () => (await actor.getSummary())!.state;
const alarmIn = () => (storage.alarm() === null ? null : storage.alarm()! - Date.now());
const dueIn = () => {
  const row = db.row<{ next_due_at: number | null }>("SELECT next_due_at FROM cars WHERE id = ?", CAR)!;
  return row.next_due_at === null ? null : row.next_due_at - Date.now();
};
const dataCalls = () => tesla.calls.filter((c) => c.url.includes("/vehicle_data")).length;
const statusCalls = () => tesla.calls.filter((c) => new URL(c.url).pathname === `/api/1/vehicles/${EID}`).length;

/** Plant a stored machine state. */
async function plant(s: Partial<MachineState>): Promise<void> {
  await storage.put(MACHINE_STATE_KEY, { ...freshState(Date.now()), ...s });
  // Planted behind the object's back: a new object reads it, as after an eviction.
  renewActor();
}

describe("a car with no stored state", () => {
  it("E1: a brand-new car's first poll: one online status read, a full reading in the same pass, online, not asleep", async () => {
    answer(parked({ at: NOW - 3 * 3_600_000 }));
    await tick();
    expect([statusCalls(), dataCalls()]).toEqual([1, 1]);
    expect(await label()).toBe("online");
  });

  it("E2: a summary asked before any poll: unknown, every reading empty", async () => {
    const summary = (await actor.getSummary())!;
    expect(summary).toMatchObject({ state: "unknown", since: null, batteryLevel: null, odometerKm: null });
  });

  it("R2: a new car cannot fall asleep before the idle period has run from its first use", async () => {
    for (let m = 0; m <= 14; m += 2) {
      at(m * MIN);
      answer(parked({ at: Date.now() }));
      await tick();
    }
    expect(await label()).toBe("online");
    at(15 * MIN);
    answer(parked({ at: Date.now() }));
    await tick();
    expect(await label()).toBe("falling_asleep");
  });
});

describe("one poll result, completely", () => {
  it("E3: a reading that closes a drive brings the car online in that poll, with one next poll at the online cadence", async () => {
    answer(parked({ at: NOW }));
    await tick();
    answer(driving({ at: at(10 * S), odometer: 1000 }));
    await tick();
    answer(driving({ at: at(20 * S), odometer: 1002 }));
    await tick();
    answer(parked({ at: at(30 * S), odometer: 1003 }));
    await tick();
    expect(await label()).toBe("online");
    expect(db.row("SELECT end_date_at FROM drives")).toEqual({ end_date_at: NOW + 30 * S });
    expect(alarmIn()).toBe(15 * S);
  });

  it("E6: a stale reading teaches nothing: dataAt stays, no trail position, no tyre row", async () => {
    answer(parked({ at: NOW }));
    await tick();
    const known = () => db.count("positions") + ((storage.data.get("buffer") as unknown[] | undefined)?.length ?? 0);
    const positions = known();
    const tyres = db.count("tyre_readings");
    at(10 * MIN);
    answer(parked({ at: NOW - MIN, batteryLevel: 10, tpms: { tpms_soft_warning_fl: true } }));
    await tick();
    const summary = (await actor.getSummary())!;
    expect(summary.dataAt).toBe(NOW);
    expect(summary.batteryLevel).toBe(70);
    expect(known()).toBe(positions);
    expect(db.count("tyre_readings")).toBe(tyres);
  });
});

describe("the location trail", () => {
  it("E7: a car held awake by sentry, read once a minute for 30 min: trail positions at 5, 10 … 30", async () => {
    for (let m = 0; m <= 30; m++) {
      answer(parked({ at: at(m * MIN), sentryMode: true }));
      await tick();
    }
    // Minute 0 is the reading that brought the car online (R36), not the trail's.
    const minutes = db
      .rows<{ date_at: number }>("SELECT date_at FROM positions WHERE drive_id IS NULL ORDER BY date_at")
      .map((p) => (p.date_at - NOW) / MIN);
    expect(minutes).toEqual([0, 5, 10, 15, 20, 25, 30]);
  });

  it("E8: online 4 min, a drive, online again: the new stretch starts a fresh clock", async () => {
    for (let m = 0; m <= 4; m++) {
      answer(parked({ at: at(m * MIN), sentryMode: true }));
      await tick();
    }
    answer(driving({ at: at(4 * MIN + 30 * S), odometer: 1000 }));
    await tick();
    answer(parked({ at: at(6 * MIN), odometer: 1002, sentryMode: true }));
    await tick();
    answer(parked({ at: at(7 * MIN), odometer: 1002, sentryMode: true }));
    await tick();
    const parkedRows = db.rows<{ date_at: number }>("SELECT date_at FROM positions WHERE drive_id IS NULL");
    expect(parkedRows.map((p) => (p.date_at - NOW) / MIN)).toEqual([0]);
    expect((await state()).trailDueAt).toBe(NOW + 11 * MIN);
  });

  it("E9: a charging car read every 5 s for 12 min: two trail positions, at about 5 and 10 minutes", async () => {
    answer(parked({ at: NOW }));
    await tick();
    for (let t = 5 * S; t <= 12 * MIN; t += 5 * S) {
      answer(charging({ at: at(t), chargerPower: 11 }));
      await tick();
    }
    const trail = db
      .rows<{ date_at: number }>(
        "SELECT date_at FROM positions WHERE drive_id IS NULL AND date_at > ? AND id NOT IN (SELECT position_id FROM charging_processes)",
        NOW,
      )
      .map((p) => Math.round((p.date_at - NOW) / MIN));
    expect(trail).toEqual([5, 10]);
  });
});

describe("the location trail after sleep", () => {
  it("M6 E49: a car found asleep by a status read, back online 10 min later: its first reading's position is written once", async () => {
    await tick(); // online, parked: the trail clock starts
    vehicle.state = "asleep";
    at(MIN);
    await tick();
    expect(await label()).toBe("asleep");
    // Two online status reads 15 s apart, then the full reading (M5 R12).
    for (const t of [10 * MIN, 10 * MIN + 15 * S, 10 * MIN + 30 * S]) {
      at(t);
      answer(parked({ at: Date.now() }));
      await tick();
      if ((await label()) === "online") break;
    }
    expect(await label()).toBe("online");
    await actor.stop(CAR); // writes what the buffer holds
    // One position since the car slept: the reading that brought it back.
    expect(db.rows("SELECT date_at FROM positions WHERE date_at > ?", NOW + MIN)).toEqual([{ date_at: Date.now() }]);
  });
});

describe("suspend and resume", () => {
  async function onlineCar(v = parked({ at: NOW })) {
    answer(v);
    await tick();
    expect(await label()).toBe("online");
  }

  it("E10: sentry on: refused with M5's sentry message, state unchanged", async () => {
    await onlineCar(parked({ at: NOW, sentryMode: true }));
    expect(await actor.suspendLogging()).toEqual({ ok: false, reason: expect.stringContaining("Sentry") });
    expect(await label()).toBe("online");
  });

  it("E11: an idle online car two minutes after waking: falling asleep, buffer empty, last position the reading's, cron in 21 min", async () => {
    await onlineCar();
    at(2 * MIN);
    expect(await actor.suspendLogging()).toEqual({ ok: true });
    expect(await label()).toBe("falling_asleep");
    expect(storage.data.get("buffer")).toBeUndefined();
    expect(db.row("SELECT MAX(date_at) AS last FROM positions")).toEqual({ last: NOW });
    expect(alarmIn()).toBeNull();
    expect(dueIn()).toBe(21 * MIN);
  });

  it("E12: with suspend_min 12 the deadline is 12 minutes away", async () => {
    db.sqlite.prepare("UPDATE car_settings SET suspend_min = 12").run();
    await onlineCar();
    await actor.suspendLogging();
    expect(dueIn()).toBe(12 * MIN);
  });

  it("E13: while driving: refused, naming driving", async () => {
    await onlineCar();
    answer(driving({ at: at(10 * S) }));
    await tick();
    expect(await actor.suspendLogging()).toEqual({ ok: false, reason: expect.stringContaining("driving") });
  });

  it("E14: before the first poll: refused, naming unknown", async () => {
    expect(await actor.suspendLogging()).toEqual({ ok: false, reason: expect.stringContaining("unknown") });
  });

  it("E15: no car registered: the wake command's text; resume reports not ok", async () => {
    await storage.delete("carId");
    const wake = await actor.wake();
    expect(await actor.suspendLogging()).toEqual(wake);
    expect(wake.ok).toBe(false);
    expect(await actor.resumeLogging()).toEqual({ ok: false });
  });

  it("E16: asleep, or already falling asleep: ok, nothing written or rescheduled", async () => {
    vehicle.state = "asleep";
    await tick();
    const due = dueIn();
    const alarm = storage.alarm();
    const writes = db.count("positions");
    expect(await actor.suspendLogging()).toEqual({ ok: true });
    expect([dueIn(), storage.alarm(), db.count("positions")]).toEqual([due, alarm, writes]);

    await plant({ phase: "falling_asleep", last: parked({ at: NOW }) });
    expect(await actor.suspendLogging()).toEqual({ ok: true });
    expect(db.count("positions")).toBe(writes);
  });

  it("E17: a Volvo, Škoda or Pleos car: refused with the capability text, state unchanged", async () => {
    for (const provider of ["volvo", "skoda", "pleos"]) {
      db.close();
      setup(provider);
      await storage.put("carId", CAR);
      await plant({ phase: "online", last: parked({ at: NOW }) });
      expect(await actor.suspendLogging()).toEqual({
        ok: false,
        reason: "EVBook only reads this car; it sends it no commands",
      });
      expect((await state()).phase).toBe("online");
    }
  });

  it("E18: an online car that never sent a reading: refused, no reading yet", async () => {
    await plant({ phase: "online", last: null });
    expect(await actor.suspendLogging()).toEqual({ ok: false, reason: expect.stringMatching(/no reading/i) });
  });

  it("E19: req_not_unlocked on and the car unlocked: refused with the unlocked message; off: accepted", async () => {
    db.sqlite.prepare("UPDATE car_settings SET req_not_unlocked = 1").run();
    await onlineCar(parked({ at: NOW, locked: false }));
    expect(await actor.suspendLogging()).toEqual({ ok: false, reason: expect.stringMatching(/must be locked/i) });
    db.sqlite.prepare("UPDATE car_settings SET req_not_unlocked = 0").run();
    expect(await actor.suspendLogging()).toEqual({ ok: true });
  });

  it("E20: resume on a car falling asleep: online, next poll within 1 s", async () => {
    await onlineCar();
    await actor.suspendLogging();
    expect(await actor.resumeLogging()).toEqual({ ok: true });
    expect(await label()).toBe("online");
    expect(alarmIn()).toBeLessThanOrEqual(1 * S);
  });

  it("E21: resume on a parked online car: state unchanged, next poll brought within 10 s", async () => {
    await onlineCar();
    // The next poll as the cron would hold it: minutes away, no alarm.
    await storage.deleteAlarm();
    await storage.put("nextDueAt", Date.now() + 5 * MIN);
    expect(await actor.resumeLogging()).toEqual({ ok: true });
    expect(await label()).toBe("online");
    expect(alarmIn()).toBeLessThanOrEqual(10 * S);
  });

  it("M5 E59: suspend writes buffered positions before the suspend position and leaves nothing buffered", async () => {
    await onlineCar();
    answer(driving({ at: at(10 * S), odometer: 1000 }));
    await tick();
    answer(parked({ at: at(20 * S), odometer: 1002 }));
    await tick();
    // A position still waiting in the buffer when the owner asks.
    await storage.put("buffer", [{ driveId: null, attrs: createPosition(parked({ at: NOW + 21 * S })) }]);
    await storage.put("bufferStartedAt", Date.now());
    renewActor(); // put behind the object's back: a new object reads it
    at(25 * S);
    expect(await actor.suspendLogging()).toEqual({ ok: true });
    expect(storage.data.get("buffer")).toBeUndefined();
    const last = db.rows<{ date_at: number }>("SELECT date_at FROM positions ORDER BY id DESC LIMIT 2");
    expect(last.map((p) => p.date_at)).toEqual([NOW + 20 * S, NOW + 21 * S]);
  });

  it("M5 E76: resume on an asleep car keeps it asleep; the next status read comes within 10 s, with no full read", async () => {
    vehicle.state = "asleep";
    await tick();
    await tick();
    expect(dueIn()).toBe(60 * S);
    await actor.resumeLogging();
    expect(alarmIn()).toBeLessThanOrEqual(10 * S);
    vehicle.state = "online";
    await tick();
    expect(dataCalls()).toBe(0);
    expect(await label()).toBe("asleep");
  });
});

describe("resume (amendment F2)", () => {
  it("M5 E88: an asleep car, logging suspended, resumed: a status read within 10 s, and no full read", async () => {
    answer(parked({ at: NOW }));
    await tick();
    expect(await actor.suspendLogging()).toEqual({ ok: true });
    vehicle.state = "asleep";
    // The cron's polls from here: asleep recorded, then a steady minute, whose deadline stays as it was.
    for (let m = 21; m <= 25; m++) {
      at(m * MIN);
      await actor.pollDue(CAR);
    }
    expect(await label()).toBe("asleep");
    const calls = dataCalls();
    const statuses = statusCalls();
    at(25 * MIN + 20 * S);
    expect(await actor.resumeLogging()).toEqual({ ok: true });
    const alarm = storage.alarm();
    expect(alarm).not.toBeNull();
    expect(alarm! - Date.now()).toBeLessThanOrEqual(10 * S);
    at(alarm! - NOW);
    await actor.alarm();
    expect(statusCalls()).toBe(statuses + 1);
    expect(dataCalls()).toBe(calls);
  });
});

describe("wake", () => {
  it("E33: wake on an asleep car: wake_up called, next poll within 1 s, one status read plus a reading brings it online", async () => {
    vehicle.state = "asleep";
    await tick();
    expect(await actor.wake()).toEqual({ ok: true });
    expect(tesla.calls.some((c) => c.url.endsWith("/wake_up"))).toBe(true);
    expect(alarmIn()).toBeLessThanOrEqual(1 * S);
    answer(parked({ at: at(5 * S) }));
    await tick();
    expect(await label()).toBe("online");

    // Awake: no call at all.
    const calls = tesla.calls.length;
    expect(await actor.wake()).toEqual({ ok: true });
    expect(tesla.calls.length).toBe(calls);
  });
});

describe("upgrade from the previous version's state", () => {
  /** A drive the previous version left open, with positions a minute apart from `start`. */
  function oldDrive(start: number, kms: number[]): number {
    const id = db.row<{ id: number }>(
      "INSERT INTO drives (car_id, start_date_at) VALUES (?, ?) RETURNING id",
      CAR,
      start,
    )!.id;
    kms.forEach((km, i) =>
      db.sqlite
        .prepare("INSERT INTO positions (car_id, drive_id, date_at, odometer) VALUES (?, ?, ?, ?)")
        .run(CAR, id, start + i * MIN, km),
    );
    return id;
  }

  function oldStates(): void {
    db.sqlite
      .prepare("INSERT INTO states (car_id, state, start_date_at) VALUES (?, 'online', ?)")
      .run(CAR, NOW - 3_600_000);
  }

  it("E47: an old fsm (malformed) and a full buffer: the tick works, the buffer is written first, unknown, fsm gone", async () => {
    await storage.put("fsm", "{{not json");
    await storage.put("buffer", [
      { driveId: null, attrs: createPosition(parked({ at: NOW - 3 * S })) },
      { driveId: null, attrs: createPosition(parked({ at: NOW - 2 * S })) },
    ]);
    await storage.put("bufferStartedAt", NOW - 3 * S);
    answer(parked({ at: NOW }));
    await tick();
    expect(storage.data.get("lastError")).toBeUndefined();
    expect(storage.data.has("fsm")).toBe(false);
    expect(storage.data.get("buffer")).toBeUndefined();
    expect(db.rows("SELECT date_at FROM positions ORDER BY id").slice(0, 2)).toEqual([
      { date_at: NOW - 3 * S },
      { date_at: NOW - 2 * S },
    ]);
    expect(await label()).toBe("unknown");
    expect(dataCalls()).toBe(0);
  });

  it("E48: an old breaker:apiError at 2: one generic error does not pause the car", async () => {
    await storage.put("breaker:apiError", { count: 2, since: NOW - MIN });
    await plant({ phase: "online", last: parked({ at: NOW }) });
    tesla.failNext("/vehicle_data", 502);
    await tick();
    expect(alarmIn()).toBe(20 * S);
  });

  it("M5 E68: an old fsm object and no new key: cold start, a status read first, the object not read and gone", async () => {
    await storage.put("fsm", { state: "asleep", interval: 60 });
    oldStates();
    answer(parked({ at: NOW }));
    await tick();
    expect([statusCalls(), dataCalls()]).toEqual([1, 0]);
    expect(await label()).toBe("unknown");
    expect(storage.data.has("fsm")).toBe(false);
  });

  it("M5 E77: a valid new state and an fsm object (a downgrade, then an upgrade): cold start; the new state is not used", async () => {
    await plant({ phase: "online", last: parked({ at: NOW - MIN }) });
    await storage.put("fsm", { state: "online" });
    answer(parked({ at: NOW }));
    await tick();
    expect(dataCalls()).toBe(0);
    expect((await state()).last).toBeNull();
    expect(await label()).toBe("unknown");
  });

  it("M5 E70: an upgrade while the car is asleep: no full read; the first pass records asleep", async () => {
    await storage.put("fsm", { state: "asleep" });
    oldStates();
    vehicle.state = "asleep";
    await tick();
    expect(dataCalls()).toBe(0);
    expect(await label()).toBe("asleep");
    expect(db.row("SELECT state FROM states WHERE end_date_at IS NULL")).toEqual({ state: "asleep" });
  });

  it("M5 E79 (actor): after the upgrade, two online status reads 15 s apart before the first full read", async () => {
    await storage.put("fsm", {});
    oldStates();
    answer(parked({ at: NOW }));
    await tick();
    expect(dataCalls()).toBe(0);
    expect(alarmIn()).toBe(15 * S);
    at(15 * S);
    await tick();
    expect(dataCalls()).toBe(1);
    expect(await label()).toBe("online");
  });

  it("M5 E80: a drive left open, the first reading parked: closed at its own last position, no new drive; left alone during an import", async () => {
    for (const duringImport of [false, true]) {
      db.close();
      setup();
      await storage.put("carId", CAR);
      importing = duringImport;
      oldStates();
      const id = oldDrive(NOW - 30 * MIN, [100, 101, 102]);
      await storage.put("fsm", { driving: true });
      answer(parked({ at: NOW }));
      await tick();
      at(15 * S);
      await tick();
      expect(await label()).toBe("online");
      expect(db.count("drives")).toBe(1);
      const row = db.row<{ end_date_at: number | null }>("SELECT end_date_at FROM drives WHERE id = ?", id)!;
      expect([duringImport, row.end_date_at]).toEqual([duringImport, duringImport ? null : NOW - 28 * MIN]);
    }
  });

  it("M5 E69: an upgrade mid-drive: the buffered positions are written; a new drive opens; the sweep closes drive 7; no overlap", async () => {
    oldStates();
    const seven = oldDrive(NOW - 3 * MIN, [100]);
    await storage.put("fsm", { state: "driving", drive_id: seven });
    await storage.put(
      "buffer",
      [101, 102, 103].map((km, i) => ({
        driveId: seven,
        attrs: { ...createPosition(driving({ at: NOW - (2 - i) * MIN })), odometer: km },
      })),
    );
    answer(driving({ at: NOW, odometer: 103 / 1.609344 + 0.1 }));
    await tick();
    expect(db.count("positions", "drive_id = ?", seven)).toBe(4);
    at(15 * S);
    answer(driving({ at: NOW + 15 * S, odometer: 104 / 1.609344 }));
    await tick();
    answer(driving({ at: at(30 * S), odometer: 106 / 1.609344 }));
    await tick();
    expect(await label()).toBe("driving");
    expect(db.count("drives")).toBe(2);

    await actor.stop(CAR); // writes the new drive's buffered positions
    await closeAbandonedSessions(db.db, "", Date.now());
    const drives = db.rows<{ id: number; start_km: number | null; end_km: number | null; end_date_at: number | null }>(
      "SELECT id, start_km, end_km, end_date_at FROM drives ORDER BY id",
    );
    expect(drives[0]).toMatchObject({ id: seven, end_date_at: NOW });
    expect(drives[1]!.end_date_at).toBeNull();
    // The new drive starts where drive 7 ended or later: no distance in both.
    const newStart = db.row<{ km: number }>(
      "SELECT MIN(odometer) AS km FROM positions WHERE drive_id = ?",
      drives[1]!.id,
    )!.km;
    expect(newStart).toBeGreaterThanOrEqual(drives[0]!.end_km!);
  });

  it("M5 E71: an upgrade mid-charge, the car no longer charging: the old session completes from its own samples, once", async () => {
    oldStates();
    const session = db.row<{ id: number }>(
      "INSERT INTO charging_processes (car_id, start_date_at) VALUES (?, ?) RETURNING id",
      CAR,
      NOW - 20 * MIN,
    )!.id;
    await new Repo(db.db, CAR).insertCharges(
      session,
      Array.from({ length: 11 }, (_, i) =>
        createCharge(charging({ at: NOW - 20 * MIN + i * MIN, chargeEnergyAdded: i, batteryLevel: 50 + i })),
      ),
    );
    await storage.put("fsm", { charging: true });
    answer(parked({ at: NOW, chargingState: "Complete", chargeEnergyAdded: 10 }));
    await tick();
    at(15 * S);
    await tick();
    expect(db.row("SELECT end_date_at, charge_energy_added FROM charging_processes WHERE id = ?", session)).toEqual({
      end_date_at: NOW - 10 * MIN,
      charge_energy_added: 10,
    });
    expect(db.count("charging_processes")).toBe(1);
  });
});

describe("a schedule the previous version left", () => {
  /** The previous version's state and its deadline, an hour off, in storage and in the database. */
  async function oldSchedule(): Promise<void> {
    await storage.put("fsm", { state: { name: "asleep" } });
    await storage.put("nextDueAt", NOW + 60 * MIN);
    db.sqlite.prepare("UPDATE cars SET next_due_at = ? WHERE id = ?").run(NOW + 60 * MIN, CAR);
    renewActor();
  }

  it("ensureRunning polls the car at once instead of keeping the old deadline", async () => {
    await oldSchedule();
    await actor.ensureRunning(CAR);
    expect(alarmIn()).toBe(1_000);
    expect(dueIn()).toBe(1_000 + MIN);

    at(1_000);
    await tick();
    expect(storage.data.has("fsm")).toBe(false);
    expect(statusCalls()).toBe(1);
  });

  it("pollDue polls the car although the old deadline it stored is still ahead", async () => {
    await oldSchedule();
    await actor.pollDue(CAR);
    expect(storage.data.has("fsm")).toBe(false);
    expect(statusCalls()).toBe(1);
  });

  it("this version's own far deadline is kept by both", async () => {
    await oldSchedule();
    await actor.ensureRunning(CAR);
    at(1_000);
    await tick();
    // The cold start's wake confirmation, then this version's own schedule.
    at(16 * S);
    answer(parked({ at: Date.now() }));
    await tick();
    await storage.put("nextDueAt", Date.now() + 60 * MIN);
    await storage.deleteAlarm();
    renewActor();
    const calls = tesla.calls.length;

    await actor.ensureRunning(CAR);
    expect(storage.alarm()).toBeNull();
    await actor.pollDue(CAR);
    expect(tesla.calls.length).toBe(calls);
  });
});

describe("back from an offline spell mid-drive, with history (amendment A1)", () => {
  /** One earlier session with samples, so new rows never get ids that match old ones by chance. */
  async function history(): Promise<void> {
    const repo = new Repo(db.db, CAR);
    for (let i = 0; i < 3; i++) {
      const id = await repo.openChargingProcess(NOW - (i + 2) * 86_400_000, createPosition(parked({ at: NOW })));
      await repo.insertCharges(
        id,
        Array.from({ length: 7 }, (_, k) => createCharge(charging({ at: NOW - (i + 2) * 86_400_000 + k * MIN }))),
      );
    }
  }

  /** Poll on the runtime's own schedule until the wall clock passes `untilMs` after NOW. */
  async function pollUntil(untilMs: number): Promise<void> {
    for (let i = 0; i < 200; i++) {
      const next = nextPollAt();
      if (next > NOW + untilMs) return;
      at(next - NOW);
      await tick();
    }
    throw new Error("the runtime never got there");
  }

  async function driveThenLose(): Promise<number> {
    await history();
    answer(parked({ at: NOW, idealRange: 180 }));
    await tick();
    answer(driving({ at: at(10 * S), odometer: 1000, idealRange: 180 }));
    await tick();
    answer(driving({ at: at(13 * S), odometer: 1001, idealRange: 180 }));
    await tick();
    const first = (await state()).drive!.id;
    vehicle.state = "offline";
    return first;
  }

  it("M5 E81: offline 8 min, back in D with 10 miles more: drive closed, one reconstructed session, a new drive logged", async () => {
    const lost = await driveThenLose();
    await pollUntil(8 * MIN);
    expect(await label()).toBe("driving");
    answer(driving({ at: at(8 * MIN + 30 * S), odometer: 1004, idealRange: 190 }));
    await tick();
    answer(driving({ at: at(8 * MIN + 33 * S), odometer: 1005, idealRange: 190 }));
    await tick();
    expect(storage.data.get("lastError")).toBeUndefined();
    expect(db.row("SELECT end_date_at, end_before_at FROM drives WHERE id = ?", lost)).toEqual({
      end_date_at: NOW + 13 * S,
      end_before_at: NOW + 8 * MIN + 30 * S,
    });
    expect(db.count("charging_processes", "reconstructed = 1")).toBe(1);
    const current = (await state()).drive!.id;
    expect(current).not.toBe(lost);
    await actor.stop(CAR);
    expect(db.count("positions", "drive_id = ?", current)).toBeGreaterThanOrEqual(2);
  });

  it("M5 E81: the same after the drive timed out (back after 21 min): one reconstructed session", async () => {
    await driveThenLose();
    await pollUntil(20 * MIN);
    expect(await label()).toBe("offline");
    // Back: two online status reads (R12), then the reading.
    answer(driving({ at: NOW + 21 * MIN, odometer: 1004, idealRange: 190 }));
    await pollUntil(22 * MIN);
    expect(await label()).toBe("driving");
    expect(storage.data.get("lastError")).toBeUndefined();
    expect(db.count("charging_processes", "reconstructed = 1")).toBe(1);
  });
});

describe("wake confirmation at a cold start and its window (amendments A3, A4)", () => {
  function history(): void {
    db.sqlite
      .prepare("INSERT INTO states (car_id, state, start_date_at) VALUES (?, 'asleep', ?)")
      .run(CAR, NOW - 3_600_000);
  }

  it("M5 E82: states rows but no valid stored state, a brief online blip: no full read until a second online read in the window", async () => {
    history();
    answer(parked({ at: NOW }));
    await tick(); // online: a first
    vehicle.state = "asleep";
    at(15 * S);
    await tick(); // the blip is over
    vehicle.state = "online";
    at(30 * S);
    await tick(); // a new first
    expect(dataCalls()).toBe(0);
    at(45 * S);
    await tick(); // the second, 15 s later
    expect(dataCalls()).toBe(1);
    expect(await label()).toBe("online");
  });

  it("M5 E83: a newly added car with no history answering online is read in full after that one status read", async () => {
    answer(parked({ at: NOW }));
    await tick();
    expect([statusCalls(), dataCalls()]).toEqual([1, 1]);
    expect(await label()).toBe("online");
  });

  it("M5 E84: online, an HTTP 503, online 60 s later: no full read; the last counts as a new first", async () => {
    vehicle.state = "asleep";
    await tick();
    vehicle.state = "online";
    at(MIN);
    await tick();
    expect((await state()).onlineReads).toBe(1);
    tesla.failNext(`/vehicles/${EID}`, 503);
    at(MIN + 15 * S);
    await tick();
    expect((await state()).onlineReads).toBe(0);
    at(2 * MIN + 15 * S);
    await tick();
    expect(dataCalls()).toBe(0);
    expect(await state()).toMatchObject({ phase: "asleep", onlineReads: 1, firstOnlineAt: NOW + 2 * MIN + 15 * S });
  });

  it("M5 E85: online, then online again 15 s later: a full read", async () => {
    vehicle.state = "asleep";
    await tick();
    answer(parked({ at: NOW + MIN }));
    at(MIN);
    await tick();
    at(MIN + 15 * S);
    await tick();
    expect(dataCalls()).toBe(1);
    expect(await label()).toBe("online");
  });
});

describe("a write that keeps failing (amendments-7 W1–W4)", () => {
  it("M6 E50: writes fail for 10 minutes on an awake, idle car: at most 3 full reads close together, then a pause of at least 5 minutes; then logging resumes", async () => {
    vehicle.state = "asleep";
    await tick();
    expect(await label()).toBe("asleep");
    answer(parked({ at: NOW + MIN }));
    refuseWrites = true;

    const fullReads: number[] = [];
    let healthShown = false;
    for (let i = 0; i < 100; i++) {
      const next = nextPollAt();
      if (next > NOW + 10 * MIN) break;
      at(next - NOW);
      const before = dataCalls();
      await tick();
      if (dataCalls() > before) fullReads.push(Date.now() - NOW);
      if ((await actor.getSummary())!.healthy === false) healthShown = true;
    }
    // At most three close together, then nothing for at least five minutes.
    // (Fewer than three: a status read held behind a failed reading does not
    // advance the wake confirmation, so the next poll may read status only.)
    expect(fullReads.length).toBeGreaterThanOrEqual(1);
    const close = fullReads.filter((t) => t - fullReads[0]! < 5 * MIN);
    expect(close.length).toBeLessThanOrEqual(3);
    // Never more than one full read after those in the 10 minutes (review M6).
    expect(fullReads.length - close.length).toBeLessThanOrEqual(1);
    for (let k = close.length; k < fullReads.length; k++)
      expect(fullReads[k]! - fullReads[k - 1]!).toBeGreaterThanOrEqual(5 * MIN);
    expect(healthShown).toBe(true);
    const shown = await actor.getSummary();
    expect(shown!.lastError).toContain("read-only");

    // Writes work again: logging resumes, and nothing was written twice.
    refuseWrites = false;
    for (let i = 0; i < 20 && (await label()) !== "online"; i++) {
      const next = nextPollAt();
      at(next - NOW);
      await tick();
    }
    expect(await label()).toBe("online");
    expect((await actor.getSummary())!.healthy).toBe(true);
    expect(db.rows("SELECT state FROM states ORDER BY start_date_at")).toEqual([
      { state: "asleep" },
      { state: "online" },
    ]);
    expect(writeErrorCount()).toBe(0);
  });
});

describe("a write outage lets an idle car sleep (amendments-7 W1–W4)", () => {
  /** When the fake car was last read in full; it falls asleep 15 minutes after, as an idle Tesla does. */
  let lastFullRead = NOW;
  let fullReads: number[] = [];
  let fellAsleepAt: number | null = null;
  /** Full reads made while the fake car was asleep: there must be none. */
  let readWhileAsleep = 0;
  /** What the car answers at time t; an idle car is parked. */
  let reading: (t: number) => VehicleData = (t) => parked({ at: t });
  /** Whether the car falls asleep when left alone (not while driving or charging). */
  let sleeps = true;

  /**
   * Run the runtime on its two clocks until `untilMs` after NOW: the alarm when
   * one is armed, and the cron each minute for a car whose published deadline
   * is due (as `runScheduled` does), even a stale one.
   */
  async function run(untilMs: number, each?: () => Promise<void>): Promise<void> {
    for (let i = 0; i < 5_000; i++) {
      const now = Date.now();
      const alarm = storage.alarm();
      const nextMinute = NOW + (Math.floor((now - NOW) / MIN) + 1) * MIN;
      const t = alarm !== null && alarm <= nextMinute ? Math.max(alarm, now) : nextMinute;
      if (t > NOW + untilMs) return;
      at(t - NOW);
      if (sleeps && vehicle.state === "online" && t - lastFullRead >= 15 * MIN) {
        vehicle.state = "asleep";
        fellAsleepAt ??= t;
      }
      vehicle.data = reading(t) as unknown as Record<string, unknown>;
      if (alarm !== null && alarm <= t) {
        await storage.deleteAlarm(); // workerd consumes it as the handler starts
        await actor.alarm();
      } else {
        const due = db.row<{ next_due_at: number | null }>(
          "SELECT next_due_at FROM cars WHERE id = ?",
          CAR,
        )!.next_due_at;
        if (due === null || due <= t + 30 * S) await actor.pollDue(CAR);
      }
      await each?.();
    }
    throw new Error("the simulation did not finish");
  }

  async function start(first: (t: number) => VehicleData = (t) => parked({ at: t }), canSleep = true): Promise<void> {
    lastFullRead = Date.now();
    fullReads = [];
    fellAsleepAt = null;
    readWhileAsleep = 0;
    reading = first;
    sleeps = canSleep;
    fetchSpy.mockImplementation(((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/vehicle_data")) {
        fullReads.push(Date.now() - NOW);
        if (vehicle.state === "asleep") readWhileAsleep++;
        if (vehicle.state === "online") lastFullRead = Date.now();
      }
      return tesla.fetch(input, init);
    }) as never);
    answer(first(Date.now()));
    await tick();
  }

  const duplicates = () =>
    db.rows(
      "SELECT 'position' AS kind, date_at AS at, COUNT(*) AS n FROM positions GROUP BY date_at, drive_id HAVING n > 1 " +
        "UNION ALL SELECT 'state', start_date_at, COUNT(*) FROM states GROUP BY state, start_date_at HAVING COUNT(*) > 1 " +
        // Every table an outage could write twice (review M6).
        "UNION ALL SELECT 'drive', start_date_at, COUNT(*) FROM drives GROUP BY start_date_at HAVING COUNT(*) > 1 " +
        "UNION ALL SELECT 'session', start_date_at, COUNT(*) FROM charging_processes GROUP BY start_date_at HAVING COUNT(*) > 1 " +
        "UNION ALL SELECT 'sample', date_at, COUNT(*) FROM charges GROUP BY charging_process_id, date_at HAVING COUNT(*) > 1",
    );

  it("M6 E51: an hour of failing writes, the cron's deadline included: 3 full reads, then at most one per 21 min; the car sleeps; logging resumes", async () => {
    await start();
    refuseWrites = true;
    refuseSchedule = true;
    let inError = false;
    let turnedHealthy = false;
    await run(60 * MIN, async () => {
      if (writeErrorCount() >= 3) inError = true;
      if (inError && (await actor.getSummary())!.healthy) turnedHealthy = true;
    });

    // From the first write the database refused: three full reads close
    // together, then never two within 21 minutes.
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW);
    expect(failing.length).toBeGreaterThanOrEqual(3);
    expect(failing[2]! - failing[0]!).toBeLessThan(5 * MIN);
    const later = failing.slice(2);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(inError).toBe(true);
    expect(turnedHealthy).toBe(false);
    expect(fellAsleepAt).not.toBeNull();

    refuseWrites = false;
    refuseSchedule = false;
    await run(90 * MIN);
    expect(await label()).toBe("asleep");
    expect((await actor.getSummary())!.healthy).toBe(true);
    expect(db.rows("SELECT state FROM states ORDER BY start_date_at")).toEqual([
      { state: "online" },
      { state: "asleep" },
    ]);
    expect(duplicates()).toEqual([]);
  });

  it("M6 E52: a 10-minute outage: the car sleeps no later than without one plus the silence, with no duplicated rows", async () => {
    await start();
    await run(90 * MIN);
    const baseline = fellAsleepAt;
    expect(baseline).not.toBeNull();

    db.close();
    setup();
    at(0);
    await storage.put("carId", CAR);
    await start();
    refuseWrites = true;
    refuseSchedule = true;
    await run(10 * MIN);
    refuseWrites = false;
    refuseSchedule = false;
    await run(90 * MIN);
    expect(fellAsleepAt).not.toBeNull();
    expect(fellAsleepAt!).toBeLessThanOrEqual(baseline! + 21 * MIN);
    expect(await label()).toBe("asleep");
    expect(duplicates()).toEqual([]);
  });

  /** Positions or states written twice. */
  const twice = () =>
    db.rows(
      "SELECT date_at, COUNT(*) AS n FROM positions GROUP BY date_at, drive_id, latitude, longitude HAVING n > 1 " +
        "UNION ALL SELECT start_date_at, COUNT(*) FROM states GROUP BY state, start_date_at HAVING COUNT(*) > 1 " +
        "UNION ALL SELECT start_date_at, COUNT(*) FROM drives GROUP BY start_date_at HAVING COUNT(*) > 1 " +
        "UNION ALL SELECT start_date_at, COUNT(*) FROM charging_processes GROUP BY start_date_at HAVING COUNT(*) > 1 " +
        "UNION ALL SELECT date_at, COUNT(*) FROM charges GROUP BY charging_process_id, date_at HAVING COUNT(*) > 1",
    );

  it("M6 E53: writes fail from minute 3 to 13 while driving: logging resumes within a minute; the drive goes on; nothing twice", async () => {
    const drivingAt = (t: number) => driving({ at: t, odometer: 1000 + (t - NOW) / MIN });
    await start(drivingAt, false);
    expect(await label()).toBe("driving");
    const drive = (await state()).drive!.id;
    await run(3 * MIN);
    refuseWrites = true;
    refuseSchedule = true;
    await run(13 * MIN);
    refuseWrites = false;
    refuseSchedule = false;
    await run(20 * MIN);
    await actor.stop(CAR); // writes what the buffer holds

    const after = db.rows<{ date_at: number; drive_id: number }>(
      "SELECT date_at, drive_id FROM positions WHERE date_at > ? ORDER BY date_at",
      NOW + 13 * MIN,
    );
    expect(after[0]!.date_at).toBeLessThanOrEqual(NOW + 14 * MIN + 30 * S);
    expect(after.every((p) => p.drive_id === drive)).toBe(true);
    expect(after.at(-1)!.date_at).toBeGreaterThan(NOW + 19 * MIN);
    expect(await label()).toBe("driving");
    expect(db.count("drives")).toBe(1);
    expect(twice()).toEqual([]);
  });

  it("M6 E54: writes fail for 10 minutes while charging: logging resumes within a minute; every sample after counts", async () => {
    const chargingAt = (t: number) =>
      charging({ at: t, chargerPower: 11, chargeEnergyAdded: Math.round(((t - NOW) / MIN) * 0.18 * 100) / 100 });
    await start(chargingAt, false);
    expect(await label()).toBe("charging");
    await run(2 * MIN);
    refuseWrites = true;
    refuseSchedule = true;
    await run(12 * MIN);
    refuseWrites = false;
    refuseSchedule = false;
    await run(20 * MIN);

    const samples = db.rows<{ date_at: number; charge_energy_added: number }>(
      "SELECT date_at, charge_energy_added FROM charges ORDER BY date_at",
    );
    const resumed = samples.filter((c) => c.date_at > NOW + 12 * MIN);
    expect(resumed[0]!.date_at).toBeLessThanOrEqual(NOW + 13 * MIN + 30 * S);
    // Every full read from then on is a sample.
    const readsAfter = fullReads.filter((t) => NOW + t >= resumed[0]!.date_at);
    expect(resumed.length).toBe(readsAfter.length);

    reading = (t) =>
      parked({ at: t, chargingState: "Complete", chargeEnergyAdded: chargingAt(t).charge_state!.charge_energy_added! });
    await run(21 * MIN);
    const session = db.row<{ charge_energy_added: number }>("SELECT charge_energy_added FROM charging_processes")!;
    const all = db.rows<{ charge_energy_added: number }>("SELECT charge_energy_added FROM charges ORDER BY date_at");
    expect(session.charge_energy_added).toBeCloseTo(all.at(-1)!.charge_energy_added - all[0]!.charge_energy_added, 5);
    expect(twice()).toEqual([]);
  });

  it("M6 E55: 30 minutes of failing writes on an idle car: 3 full reads, then at most one per 21 min; it sleeps; never read in full asleep", async () => {
    await start();
    refuseWrites = true;
    refuseSchedule = true;
    await run(30 * MIN);
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW);
    expect(failing[2]! - failing[0]!).toBeLessThan(5 * MIN);
    const later = failing.slice(2);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(fellAsleepAt).not.toBeNull();
    refuseWrites = false;
    refuseSchedule = false;
    await run(60 * MIN);
    expect(readWhileAsleep).toBe(0);
    expect(await label()).toBe("asleep");
    expect(twice()).toEqual([]);
  });

  /** The tables a reading writes. */
  const READING_TABLES = /\b(states|positions|drives|charging_processes|charges|tyre_readings)\b/;

  /** E56's expectations over a 60-minute failure that the car spends idle. */
  async function idleThroughFailure(): Promise<{ healthFlipped: boolean }> {
    let inError = false;
    let healthFlipped = false;
    await run(60 * MIN, async () => {
      if (writeErrorCount() >= 3) inError = true;
      if (inError && (await actor.getSummary())!.healthy) healthFlipped = true;
    });
    expect(inError).toBe(true);
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW);
    expect(failing[2]! - failing[0]!).toBeLessThan(5 * MIN);
    const later = failing.slice(2);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(fellAsleepAt).not.toBeNull();
    return { healthFlipped };
  }

  for (const own of ["can be stored", "fails too"] as const) {
    it(`M6 E56: an hour of refused writes to a reading's tables (the car's own row ${own}): idle car sleeps; health steady; back within a minute`, async () => {
      await start();
      refuseTables = own === "fails too" ? new RegExp(`${READING_TABLES.source}|\\bcars\\b`) : READING_TABLES;
      const { healthFlipped } = await idleThroughFailure();
      expect(healthFlipped).toBe(false);
      refuseTables = null;
      const back = Date.now();
      // Write error ends within about a minute, the held readings stored in order.
      await run(back - NOW + 75 * S);
      expect(writeErrorCount()).toBe(0);
      expect((await actor.getSummary())!.healthy).toBe(true);
      await run(back - NOW + 2 * MIN);
      expect(await label()).toBe("asleep");
      // The asleep row is from when the car was seen asleep, held until now (W4).
      const asleepSince = db.row<{ start_date_at: number }>("SELECT start_date_at FROM states WHERE state = 'asleep'")!;
      expect(asleepSince.start_date_at - back).toBeLessThanOrEqual(75 * S);
      expect(asleepSince.start_date_at).toBeGreaterThanOrEqual(fellAsleepAt!);
      expect(twice()).toEqual([]);
    });
  }

  it("M6 E57: the same while driving, then parked: the car sleeps; once writes work, the next drive is logged", async () => {
    const route = (t: number) =>
      t - NOW < 20 * MIN ? driving({ at: t, odometer: 1000 + (t - NOW) / MIN }) : parked({ at: t, odometer: 1020 });
    await start(route, true);
    expect(await label()).toBe("driving");
    refuseTables = READING_TABLES;
    await run(60 * MIN);
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW);
    expect(failing[2]! - failing[0]!).toBeLessThan(5 * MIN);
    const later = failing.slice(2);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(fellAsleepAt).not.toBeNull();
    refuseTables = null;
    await run(62 * MIN);
    expect(writeErrorCount()).toBe(0);
    expect(await label()).toBe("asleep");
    // The car wakes and drives again: logged as before.
    lastFullRead = Date.now();
    vehicle.state = "online";
    reading = (t) => driving({ at: t, odometer: 1020 + (t - NOW - 62 * MIN) / MIN });
    await run(70 * MIN);
    expect(await label()).toBe("driving");
    await actor.stop(CAR);
    const open = db.row<{ id: number }>("SELECT id FROM drives WHERE end_date_at IS NULL")!;
    expect(db.count("positions", "drive_id = ? AND date_at > ?", open.id, NOW + 62 * MIN)).toBeGreaterThan(10);
    expect(twice()).toEqual([]);
  });

  it("review H3: in write error, failures with other texts and failing reads keep the car there", async () => {
    await start();
    refuseWrites = true;
    refuseSchedule = true;
    await run(5 * MIN);
    expect(writeErrorCount()).toBeGreaterThanOrEqual(3);
    const readsSoFar = fullReads.length;
    varyRefusals = true;
    refuseReads = true;
    let turnedHealthy = false;
    await run(60 * MIN, async () => {
      if ((await actor.getSummary().catch(() => null))?.healthy) turnedHealthy = true;
    });
    expect(turnedHealthy).toBe(false);
    const later = fullReads.slice(readsSoFar - 1);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    // A poll whose reads fail stores nothing: it keeps the count, it does not raise it (W1).
    expect(writeErrorCount()).toBeGreaterThanOrEqual(3);
  });

  it("review M3, W2: failures that are not consecutive do not put the car in write error", async () => {
    // A charging car: every full reading stores a sample, a store attempt each poll.
    let minute = 0;
    const sample = () => charging({ at: Date.now(), chargerPower: 11, chargeEnergyAdded: minute * 0.2 });
    answer(sample());
    await tick();
    expect(await label()).toBe("charging");
    // Each round: a poll whose writes fail, then one that goes through.
    for (let round = 0; round < 4; round++) {
      refuseWrites = true;
      at(++minute * MIN);
      answer(sample());
      await tick();
      expect(writeErrorCount()).toBe(1);
      refuseWrites = false;
      at(++minute * MIN);
      answer(sample());
      await tick();
      expect(writeErrorCount()).toBe(0);
    }
    // The held readings were stored when writes went through: one sample a minute.
    expect(db.count("charges")).toBe(minute + 1);
    expect(twice()).toEqual([]);
  });

  it("W3: in write error a store probe every minute without asking the car; a failure with a new text keeps the error", async () => {
    await start();
    refuseWrites = true;
    refuseSchedule = true;
    await run(5 * MIN);
    expect(writeErrorCount()).toBeGreaterThanOrEqual(3);
    const asked = tesla.calls.length;
    await run(10 * MIN);
    // Five more minutes: database checks only, no request to the car.
    expect(tesla.calls.length).toBe(asked);
    // A different failure while in write error: the car stays in it.
    const store = (actor as unknown as { store: { rt: { writeError: { message: string } } } }).store;
    store.rt.writeError.message = "something else";
    await run(12 * MIN);
    expect((await actor.getSummary())!.healthy).toBe(false);
    expect(tesla.calls.length).toBe(asked);
  });

  /** The car asleep and recorded asleep, `minutes` after NOW. */
  async function asleepBy(minutes: number): Promise<void> {
    await start();
    vehicle.state = "asleep";
    await run(minutes * MIN);
    expect(await label()).toBe("asleep");
  }

  /** The car wakes now, parked; the fake keeps it awake while it is read in full. */
  function wake(): void {
    lastFullRead = Date.now();
    vehicle.state = "online";
  }

  it("M6 E58: every row write fails for 30 min while no-row statements succeed; the car wakes, then drives 1:00–1:15: error ends within a minute, drive and online spell logged", async () => {
    await asleepBy(5);
    const F = Date.now() - NOW; // the failure starts
    const route = (t: number) => {
      const m = (t - NOW - F) / MIN;
      if (m < 60) return parked({ at: t, odometer: 1000 });
      if (m < 75) return driving({ at: t, odometer: 1000 + (m - 60) });
      return parked({ at: t, odometer: 1015 });
    };
    reading = route;
    refuseRows = true;
    await run(F + 10 * MIN);
    expect(writeErrorCount()).toBe(0); // an asleep car stores nothing: nothing failed
    wake();
    let enteredAt: number | null = null;
    await run(F + 30 * MIN, async () => {
      if (enteredAt === null && writeErrorCount() >= 3) enteredAt = Date.now();
    });
    expect(enteredAt).not.toBeNull();
    // Nothing reached the database during the failure, and the statements that change no row went through.
    expect(db.count("states", "start_date_at > ?", NOW + F)).toBe(0);
    const firstHeld = fullReads.find((t) => t >= F + 10 * MIN)!;

    refuseRows = false;
    let endedAt: number | null = null;
    await run(F + 59 * MIN, async () => {
      if (endedAt === null && writeErrorCount() === 0) endedAt = Date.now();
    });
    // Write error ends within about a minute after the failure.
    expect(endedAt! - (NOW + F + 30 * MIN)).toBeLessThanOrEqual(75 * S);
    expect((await actor.getSummary())!.healthy).toBe(true);
    // The online spell during the failure, from the first held reading onwards.
    const spell = db.row<{ start_date_at: number }>(
      "SELECT start_date_at FROM states WHERE state = 'online' AND start_date_at > ? ORDER BY start_date_at",
      NOW + F,
    )!;
    expect(spell.start_date_at).toBe(NOW + firstHeld);

    // The drive, logged in full.
    wake();
    await run(F + 80 * MIN);
    await actor.stop(CAR);
    const drives = db.rows<{ start_date_at: number; end_date_at: number | null; distance: number | null }>(
      "SELECT start_date_at, end_date_at, distance FROM drives",
    );
    expect(drives).toHaveLength(1);
    expect(drives[0]!.start_date_at - (NOW + F + 60 * MIN)).toBeLessThanOrEqual(45 * S);
    expect(drives[0]!.end_date_at! - (NOW + F + 75 * MIN)).toBeLessThanOrEqual(15 * S);
    expect(drives[0]!.distance!).toBeGreaterThan(14 * 1.609 * 0.9);
    expect(twice()).toEqual([]);
  });

  it("M6 E59: the car wakes during a 60-min failure of the reading's tables, its own row storable: ≤3 full reads close together, then ≤1 per 21 min; it sleeps; health in error until a reading is stored", async () => {
    await asleepBy(5);
    const F = Date.now() - NOW;
    refuseTables = READING_TABLES;
    await run(F + 5 * MIN);
    wake();
    let inError = false;
    let healthyAgainAt: number | null = null;
    let statesWhenHealthy = 0;
    const before = db.count("states");
    await run(F + 90 * MIN, async () => {
      if (writeErrorCount() >= 3) inError = true;
      if (inError && healthyAgainAt === null && (await actor.getSummary())!.healthy) {
        healthyAgainAt = Date.now();
        statesWhenHealthy = db.count("states");
      }
      if (Date.now() >= NOW + F + 60 * MIN) refuseTables = null;
    });
    expect(inError).toBe(true);
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW && t < F + 60 * MIN);
    const close = failing.filter((t) => t - failing[0]! < 5 * MIN);
    expect(close.length).toBeLessThanOrEqual(3);
    const later = failing.slice(close.length - 1);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(fellAsleepAt).not.toBeNull();
    // The probe while readings are held retries them, not the car's own row:
    // healthy again only once the failure is over and a reading is stored.
    expect(healthyAgainAt!).toBeGreaterThanOrEqual(NOW + F + 60 * MIN);
    expect(healthyAgainAt! - (NOW + F + 60 * MIN)).toBeLessThanOrEqual(75 * S);
    expect(statesWhenHealthy).toBeGreaterThan(before);
    expect(await label()).toBe("asleep");
    expect(twice()).toEqual([]);
  });

  it("M6 E60: in write error a status read that stores nothing neither ends it nor resets the count", async () => {
    await asleepBy(5);
    const F = Date.now() - NOW;
    refuseRows = true;
    wake();
    await run(F + 5 * MIN);
    expect(writeErrorCount()).toBeGreaterThanOrEqual(3);
    // The car goes back to sleep; in write error it is asked once per silence period.
    vehicle.state = "asleep";
    sleeps = false;
    const statusBefore = statusCalls();
    let counts: number[] = [];
    await run(F + 50 * MIN, async () => {
      counts.push(writeErrorCount());
    });
    // Asked twice in the 45 minutes, by status read, finding it asleep.
    expect(statusCalls() - statusBefore).toBeGreaterThanOrEqual(2);
    // Every poll's probe failed: the count only ever grew; the status reads added nothing and reset nothing.
    counts = counts.filter((n, k) => k === 0 || n !== counts[k - 1]);
    for (let k = 1; k < counts.length; k++) expect(counts[k]!).toBe(counts[k - 1]! + 1);
    expect((await actor.getSummary())!.healthy).toBe(false);
  });

  it("M6 E61: an idle car, its reading's tables failing for 60 min: no second burst, ≤1 full read in any 21 min after the first three", async () => {
    await start();
    refuseTables = READING_TABLES;
    await run(60 * MIN);
    const failing = fullReads.filter((t) => t >= firstRefusalAt! - NOW);
    const close = failing.filter((t) => t - failing[0]! < 5 * MIN);
    expect(close.length).toBeLessThanOrEqual(3);
    const later = failing.slice(close.length - 1);
    for (let k = 1; k < later.length; k++) expect(later[k]! - later[k - 1]!).toBeGreaterThanOrEqual(21 * MIN);
    expect(writeErrorCount()).toBeGreaterThanOrEqual(3);
    expect(fellAsleepAt).not.toBeNull();
    expect(readWhileAsleep).toBe(0);
  });
});

describe("per-tick cost (review M4)", () => {
  it("the stored state is validated once, not on every tick: one schema parse per full reading", async () => {
    answer(parked({ at: NOW }));
    await tick();
    const parse = spyOn(VehicleData, "safeParse");
    try {
      for (let i = 1; i <= 4; i++) {
        answer(driving({ at: at(i * 3 * S), odometer: 1000 + i }));
        await tick();
      }
      // The four readings, as the poller parses them; the state machine's own copy is not parsed again.
      expect(parse).toHaveBeenCalledTimes(4);
    } finally {
      parse.mockRestore();
    }
  });

  it("a state stored by something else is still validated", async () => {
    answer(parked({ at: NOW }));
    await tick();
    await plant({ phase: "online", last: parked({ at: NOW }), since: 42 });
    expect((await actor.getSummary())!.since).toBe(42);
  });
});

describe("makes without sleep", () => {
  it("M5 E43 / M9 E15: a Volvo the machine calls falling asleep is shown online, with no blocker and its provider", async () => {
    db.close();
    setup("volvo");
    await storage.put("carId", CAR);
    await plant({ phase: "falling_asleep", last: parked({ at: NOW, sentryMode: true }) });
    expect(await actor.getSummary()).toMatchObject({ state: "online", sleepBlocker: null, provider: "volvo" });
  });
});

describe("PR #54 review regressions", () => {
  it("keeps buffered positions when D1 fails during schedule()'s flush", async () => {
    // Car goes online and flushes its initial position, then idles past 15 min
    // so the next reading enters falling_asleep (buffers 1 parked position of age 0,
    // commits state in apply(), and flushes in schedule() for the 21-min cron wait).
    answer(parked({ at: NOW }));
    await tick();
    at(1 * MIN);
    answer(parked({ at: NOW + 1 * MIN }));
    await tick();
    expect((await storage.get<unknown[]>("buffer")) ?? []).toEqual([]);

    at(16 * MIN);
    answer(parked({ at: NOW + 16 * MIN }));
    refuseTables = /INTO positions/i;
    await tick();
    // Positions must still be in DO buffer, not rolled back.
    const buffered = (await storage.get<unknown[]>("buffer")) ?? [];
    expect(buffered.length).toBe(1);
    // Once writes recover, the buffered position lands in D1.
    refuseTables = null;
    await actor.stop(CAR);
    expect(db.count("positions", "date_at = ?", NOW + 16 * MIN)).toBe(1);
  });

  it("clears stale future nextDueAt in DO storage when resumeLogging switches onto an alarm", async () => {
    answer(parked({ at: NOW }));
    await tick();
    at(16 * MIN);
    answer(parked({ at: NOW + 16 * MIN }));
    await tick();
    expect(await label()).toBe("falling_asleep");
    expect(await storage.get<number>("nextDueAt")).toBeGreaterThan(Date.now() + 10 * MIN);

    // Owner resumes logging -> switches onto an alarm (1 s), clearing stale future nextDueAt.
    await actor.resumeLogging();
    expect(await storage.get<number>("nextDueAt")).toBeUndefined();

    // Even if the alarm is lost and DO evicts, pollDue still runs on the next minute.
    await storage.deleteAlarm();
    renewActor();
    at(18 * MIN);
    answer(parked({ at: NOW + 18 * MIN }));
    const before = dataCalls();
    await actor.pollDue(CAR);
    expect(dataCalls()).toBeGreaterThan(before);
  });

  it("keeps two-read wake confirmation for an asleep car during and after write error", async () => {
    vehicle.state = "asleep";
    await tick();
    expect(await label()).toBe("asleep");

    // Put the car into write error (count >= 3, car due now).
    const store = (actor as unknown as { store: { rt: Record<string, unknown>; commit(): Promise<void> } }).store;
    store.rt.writeError = {
      message: "read-only",
      count: 3,
      nextCarReadAt: NOW,
      nextCheckAt: NOW,
    };
    await store.commit();

    // Car blips online once during write error: must do status-only, NOT full vehicleData().
    at(MIN);
    vehicle.state = "online";
    vehicle.data = parked({ at: NOW + MIN }) as unknown as Record<string, unknown>;
    refuseWrites = true;
    const before = dataCalls();
    await tick();
    expect(dataCalls()).toBe(before);
  });

  it("preserves a poller wait error when recovering from write error on the same tick", async () => {
    answer(parked({ at: NOW }));
    await tick();
    const store = (actor as unknown as { store: { rt: Record<string, unknown>; commit(): Promise<void> } }).store;
    store.rt.writeError = {
      message: "read-only",
      count: 3,
      nextCarReadAt: NOW,
      nextCheckAt: NOW,
    };
    await store.commit();

    // DB recovers (touchCar succeeds), but Tesla returns 500 on the car read.
    at(MIN);
    tesla.failNext(`/api/1/vehicles/${EID}`, 500, '{"error":"boom"}');
    await tick();
    const summary = await actor.getSummary();
    expect(summary!.healthy).toBe(false);
    expect(summary!.lastError).toContain("500");
  });

  it("does not duplicate a charges row when a late trail or tyre write fails in apply()", async () => {
    answer(parked({ at: NOW }));
    await tick();
    at(MIN);
    answer(charging({ at: NOW + MIN, chargerPower: 11, chargeEnergyAdded: 0.1 }));
    await tick();
    expect(db.count("charges")).toBe(1);

    // At T0 + 6 min, trailCheck wants to write a parked position after chargeSample succeeds.
    at(6 * MIN);
    answer(charging({ at: NOW + 6 * MIN, chargerPower: 11, chargeEnergyAdded: 1.0 }));
    refuseTables = /INTO positions/i;
    await tick();
    expect(db.count("charges")).toBe(2);

    // Next tick with DB healthy must not replay the 6-min chargeSample a second time.
    refuseTables = null;
    at(7 * MIN);
    answer(charging({ at: NOW + 7 * MIN, chargerPower: 11, chargeEnergyAdded: 1.2 }));
    await tick();
    expect(db.count("charges", "date_at = ?", NOW + 6 * MIN)).toBe(1);
    expect(db.count("charges")).toBe(3);
  });

  it("preserves an untimed state.last across DO eviction", async () => {
    const untimed = parked({ at: NOW });
    untimed.drive_state!.timestamp = null;
    untimed.vehicle_state!.timestamp = null;
    await plant({ phase: "online", last: untimed });
    renewActor();
    const summary = await actor.getSummary();
    expect(summary?.state).toBe("online");
    expect(summary?.batteryLevel).toBe(untimed.charge_state!.battery_level);
  });
});

it("retries a refused charge completion with one final position and sample", async () => {
  answer(parked({ at: NOW }));
  await tick();
  at(MIN);
  answer(charging({ at: NOW + MIN, chargerPower: 11, chargeEnergyAdded: 0.1 }));
  await tick();
  at(2 * MIN);
  answer(parked({ at: NOW + 2 * MIN, chargingState: "Complete" }));
  refuseTables = /UPDATE charging_processes SET end_date_at/;
  await tick();
  expect(await label()).toBe("charging");
  expect(db.count("charges", "date_at = ?", NOW + 2 * MIN)).toBe(0);
  expect(db.count("positions", "date_at = ?", NOW + 2 * MIN)).toBe(0);
  renewActor();
  refuseTables = null;
  at(3 * MIN);
  answer(parked({ at: NOW + 3 * MIN }));
  await tick();
  expect(db.count("charges", "date_at = ?", NOW + 2 * MIN)).toBe(1);
  expect(db.count("positions", "date_at = ?", NOW + 2 * MIN)).toBe(1);
  expect(db.count("charging_processes", "end_date_at = ?", NOW + 2 * MIN)).toBe(1);
});

it("retries a queued trail write after eviction without repeating the charge sample", async () => {
  answer(parked({ at: NOW }));
  await tick();
  at(MIN);
  answer(charging({ at: NOW + MIN, chargerPower: 11, chargeEnergyAdded: 0.1 }));
  await tick();
  at(6 * MIN);
  answer(charging({ at: NOW + 6 * MIN, chargerPower: 11, chargeEnergyAdded: 1.0 }));
  refuseTables = /INTO charges/i;
  await tick();
  expect(db.count("charges", "date_at = ?", NOW + 6 * MIN)).toBe(0);
  at(7 * MIN);
  answer(charging({ at: NOW + 7 * MIN, chargerPower: 11, chargeEnergyAdded: 1.1 }));
  refuseTables = /INTO positions/i;
  await tick();
  expect(db.count("charges", "date_at = ?", NOW + 6 * MIN)).toBe(1);
  renewActor();
  at(8 * MIN);
  answer(charging({ at: NOW + 8 * MIN, chargerPower: 11, chargeEnergyAdded: 1.2 }));
  refuseTables = null;
  await tick();
  expect(db.count("charges", "date_at = ?", NOW + 6 * MIN)).toBe(1);
  expect(db.count("positions", "date_at = ?", NOW + 6 * MIN)).toBe(1);
});

it("restores an active charge after the first read of its stored reading fails", async () => {
  answer(parked({ at: NOW }));
  await tick();
  at(MIN);
  answer(charging({ at: NOW + MIN, chargerPower: 11, chargeEnergyAdded: 0.1 }));
  await tick();
  expect(await label()).toBe("charging");
  renewActor();
  const original = storage.get.bind(storage);
  let fail = true;
  storage.get = async <T>(key: string) => {
    if (fail && key === "reading") {
      fail = false;
      throw new Error("temporarily unavailable");
    }
    return original<T>(key);
  };
  await expect(actor.getSummary()).rejects.toThrow("temporarily unavailable");
  at(2 * MIN);
  answer(charging({ at: NOW + 2 * MIN, chargerPower: 11, chargeEnergyAdded: 0.2 }));
  await tick();
  at(2 * MIN + 5 * S);
  await tick();
  expect(db.count("charging_processes")).toBe(1);
  expect(await label()).toBe("charging");
});
