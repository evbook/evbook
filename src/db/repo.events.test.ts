import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { charging, driving, parked } from "../../test/fixtures";
import { localDb, type LocalDb } from "../../test/local-db";
import { createCharge, createPosition, type ChargeAttrs, type PositionAttrs } from "../core/tesla/payload";
import { Repo, modalEfficiency } from "./repo";

/**
 * The event write layer against clean-room-specs/M7, on the Node platform's
 * SQLite (the kept `repo.workerd.test.ts` covers D1). Test names carry the
 * spec's edge-case ids.
 */

const T0 = 1_700_000_000_000;
const MIN = 60_000;
const CAR = 1;

let db: LocalDb;
let fetchSpy: ReturnType<typeof spyOn>;

/** A writer whose address resolution and elevation step are scripted and counted. */
class ScriptedRepo extends Repo {
  lookups: [number | null, number | null][] = [];
  elevationCalls = 0;
  failElevation = false;
  /** The address id each lookup returns (null: a failed lookup). */
  answer: number | null = null;

  override async resolveAddress(latitude: number | null, longitude: number | null): Promise<number | null> {
    this.lookups.push([latitude, longitude]);
    return this.answer;
  }

  override async enrichElevations(): Promise<{ filled: number; requests: number; skipped: number }> {
    this.elevationCalls++;
    if (this.failElevation) throw new Error("elevation service down");
    return { filled: 0, requests: 0, skipped: 0 };
  }
}

beforeEach(() => {
  db = localDb(CAR);
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => Promise.reject(new Error("offline"))) as never);
});

afterEach(() => {
  db.close();
  fetchSpy.mockRestore();
});

const repo = () => new ScriptedRepo(db.db, CAR);

function address(): number {
  return db.row<{ id: number }>(
    "INSERT INTO addresses (display_name, inserted_at, updated_at) VALUES ('Somewhere', 0, 0) RETURNING id",
  )!.id;
}

async function driveWith(r: Repo, positions: PositionAttrs[]): Promise<number> {
  const id = await r.openDrive(positions[0]?.date_at ?? T0);
  await r.insertPositions(positions.map((attrs) => ({ driveId: id, attrs })));
  return id;
}

/** A drive position: odometer in km here, as stored. */
function pos(at: number, km: number | null, extra: Partial<PositionAttrs> = {}): PositionAttrs {
  return { ...createPosition(driving({ at })), odometer: km, ...extra };
}

const drive = (id: number) => db.row<Record<string, number | null>>("SELECT * FROM drives WHERE id = ?", id);

describe("state timeline", () => {
  it("E1: online then asleep 60 s later: online is [T0, T0+60 s], asleep is open", async () => {
    const r = repo();
    await r.startState("online", T0);
    await r.startState("asleep", T0 + 60_000);
    expect(db.rows("SELECT state, start_date_at, end_date_at FROM states ORDER BY start_date_at")).toEqual([
      { state: "online", start_date_at: T0, end_date_at: T0 + 60_000 },
      { state: "asleep", start_date_at: T0 + 60_000, end_date_at: null },
    ]);
  });

  it("E2: online twice is one row", async () => {
    const r = repo();
    await r.startState("online", T0);
    await r.startState("online", T0 + 60_000);
    expect(db.count("states")).toBe(1);
  });

  it("E3: a state reported before the open row's start ends that row at its start", async () => {
    const r = repo();
    await r.startState("online", T0);
    await r.startState("asleep", T0 - 60_000);
    expect(db.rows("SELECT state, start_date_at, end_date_at FROM states ORDER BY id")).toEqual([
      { state: "online", start_date_at: T0, end_date_at: T0 },
      { state: "asleep", start_date_at: T0 - 60_000, end_date_at: null },
    ]);
  });
});

describe("car identity", () => {
  it("E4: a null keeps the stored value, a value replaces it, and updated_at moves on", async () => {
    db.sqlite.prepare("UPDATE cars SET model = 'S', updated_at = 0 WHERE id = ?").run(CAR);
    await repo().updateCar({
      name: "Bro",
      model: null,
      trim_badging: null,
      exterior_color: null,
      wheel_type: null,
      spoiler_type: null,
    });
    const car = db.row<{ model: string; name: string; updated_at: number }>(
      "SELECT model, name, updated_at FROM cars WHERE id = ?",
      CAR,
    )!;
    expect(car).toMatchObject({ model: "S", name: "Bro" });
    expect(car.updated_at).toBeGreaterThan(0);
  });
});

describe("closing a drive", () => {
  it("E5: three positions over 10 min: kept, with every aggregate", async () => {
    const r = repo();
    const id = await driveWith(r, [
      pos(T0, 1609.34, { speed: 16, ideal_battery_range_km: 321.87, outside_temp: 12.5 }),
      pos(T0 + 5 * MIN, 1625.43, { speed: 121, ideal_battery_range_km: 313.82, outside_temp: 12.5 }),
      pos(T0 + 10 * MIN, 1641.53, { speed: 64, ideal_battery_range_km: 305.78, outside_temp: 12.5 }),
    ]);
    const result = await r.closeDrive(id);
    expect(result.deleted).toBe(false);
    expect(result.durationMin).toBe(10);
    expect(result.distance).toBeCloseTo(32.19, 2);
    expect(drive(id)).toMatchObject({
      duration_min: 10,
      start_km: 1609.34,
      end_km: 1641.53,
      speed_max: 121,
      start_ideal_range_km: 321.87,
      end_ideal_range_km: 305.78,
      outside_temp_avg: 12.5,
      start_date_at: T0,
      end_date_at: T0 + 10 * MIN,
    });
  });

  it("E6: positions with rated but no ideal range: ideal columns NULL, rated from first and last", async () => {
    const r = repo();
    const id = await driveWith(r, [
      pos(T0, 100, { ideal_battery_range_km: null, rated_battery_range_km: 300 }),
      pos(T0 + MIN, 105, { ideal_battery_range_km: null, rated_battery_range_km: 296 }),
    ]);
    await r.closeDrive(id);
    expect(drive(id)).toMatchObject({
      start_ideal_range_km: null,
      end_ideal_range_km: null,
      start_rated_range_km: 300,
      end_rated_range_km: 296,
    });
  });

  it("E7: positions written out of time order: start and end by time", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0 + 2 * MIN, 120), pos(T0, 100), pos(T0 + MIN, 110)]);
    await r.closeDrive(id);
    expect(drive(id)).toMatchObject({ start_km: 100, end_km: 120, start_date_at: T0, end_date_at: T0 + 2 * MIN });
  });

  it("E8: the outer positions have no odometer: distance between the middle two", async () => {
    const r = repo();
    const id = await driveWith(r, [
      pos(T0, null),
      pos(T0 + 5 * MIN, 1625.43),
      pos(T0 + 10 * MIN, 1641.53),
      pos(T0 + 15 * MIN, null),
    ]);
    const result = await r.closeDrive(id);
    expect(result.deleted).toBe(false);
    expect(result.distance).toBeCloseTo(16.1, 2);
  });

  it("E9: two positions with the same odometer: discarded, no drives row", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100), pos(T0 + MIN, 100)]);
    expect(await r.closeDrive(id)).toEqual({ deleted: true, distance: null, durationMin: null });
    expect(db.count("drives")).toBe(0);
  });

  it("E10: one position: discarded", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100)]);
    expect((await r.closeDrive(id)).deleted).toBe(true);
  });

  it("E11: a discarded drive's positions stay, belonging to no drive", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100), pos(T0 + MIN, 100.005)]);
    expect((await r.closeDrive(id)).deleted).toBe(true);
    expect(db.rows("SELECT drive_id FROM positions")).toEqual([{ drive_id: null }, { drive_id: null }]);
  });

  it("E12: a drive starting at a place's centre and ending in Paris: start place 1, end none", async () => {
    db.sqlite
      .prepare(
        "INSERT INTO geofences (id, name, latitude, longitude, radius, inserted_at, updated_at) VALUES (1, 'Home', 52.52, 13.405, 200, 0, 0)",
      )
      .run();
    const r = repo();
    const id = await driveWith(r, [
      pos(T0, 100, { latitude: 52.52, longitude: 13.405 }),
      pos(T0 + 600 * MIN, 1150, { latitude: 48.8566, longitude: 2.3522 }),
    ]);
    await r.closeDrive(id);
    expect(drive(id)).toMatchObject({ start_geofence_id: 1, end_geofence_id: null });
  });

  it("E13: positions at F and F+60 s closed with seen-over F+20 min: end F+60 s, end_before_at F+20 min", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100), pos(T0 + MIN, 101)]);
    await r.closeDrive(id, T0 + 20 * MIN);
    expect(drive(id)).toMatchObject({ end_date_at: T0 + MIN, end_before_at: T0 + 20 * MIN });
  });

  it("E14: closing again with no seen-over time, or one not later than the end, keeps end_before_at", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100), pos(T0 + MIN, 101)]);
    await r.closeDrive(id, T0 + 20 * MIN);
    await r.closeDrive(id);
    await r.closeDrive(id, T0 + 30_000);
    expect(drive(id)).toMatchObject({ end_before_at: T0 + 20 * MIN });
  });

  it("E15: a new earliest position on a closed drive with both addresses: only the start is looked up", async () => {
    const r = repo();
    r.answer = address();
    const id = await driveWith(r, [
      pos(T0, 100, { latitude: 52.5, longitude: 13.4 }),
      pos(T0 + MIN, 101, { latitude: 52.6, longitude: 13.5 }),
    ]);
    await r.closeDrive(id);
    expect(r.lookups).toHaveLength(2);
    const endAddress = drive(id)!.end_address_id;

    // The origin sweep adds an earlier position and closes again.
    await r.insertPositions([{ driveId: id, attrs: pos(T0 - 5 * MIN, 99, { latitude: 52.4, longitude: 13.3 }) }]);
    r.lookups = [];
    r.answer = address();
    await r.closeDrive(id);
    expect(r.lookups).toEqual([[52.4, 13.3]]);
    expect(drive(id)).toMatchObject({ start_address_id: r.answer, end_address_id: endAddress });
  });

  it("E16: every request fails: the close still succeeds, with NULL addresses and no elevations", async () => {
    const plain = new Repo(db.db, CAR);
    const id = await driveWith(plain, [pos(T0, 100), pos(T0 + 10 * MIN, 110)]);
    const result = await plain.closeDrive(id);
    expect(result).toMatchObject({ deleted: false, durationMin: 10 });
    expect(drive(id)).toMatchObject({ start_address_id: null, end_address_id: null, distance: 10 });

    const scripted = repo();
    scripted.failElevation = true;
    const second = await driveWith(scripted, [pos(T0 + 20 * MIN, 120), pos(T0 + 30 * MIN, 130)]);
    expect((await scripted.closeDrive(second)).deleted).toBe(false);
    expect(drive(second)!.distance).toBe(10);
  });

  it("E17: a backdated parked point as the earliest position sets the start", async () => {
    const r = repo();
    const parkedPoint = { ...createPosition(parked({ at: T0 - 5 * MIN })), odometer: 16093.4 };
    const id = await driveWith(r, [parkedPoint, pos(T0, 16094.4), pos(T0 + MIN, 16095.4)]);
    await r.closeDrive(id);
    const firstId = db.row<{ id: number }>("SELECT id FROM positions WHERE date_at = ?", T0 - 5 * MIN)!.id;
    expect(drive(id)).toMatchObject({ start_km: 16093.4, start_position_id: firstId, start_date_at: T0 - 5 * MIN });
    expect(drive(id)!.distance).toBeCloseTo(2, 5);
  });

  it("E18: an open drive from last year, 18 positions a minute and a km apart, ends at its 18th position, 17 km", async () => {
    const r = repo();
    const start = T0 - 365 * 24 * 60 * MIN;
    const id = await driveWith(
      r,
      Array.from({ length: 18 }, (_, i) => pos(start + i * MIN, 1000 + i)),
    );
    const result = await r.closeDrive(id);
    expect(drive(id)).toMatchObject({ end_date_at: start + 17 * MIN, distance: 17 });
    expect(result.durationMin).toBe(17);
  });

  it("E19: an open drive with one position is deleted", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100)]);
    await r.closeDrive(id);
    expect(drive(id)).toBeNull();
  });

  it("R8: a kept drive closed again can be discarded", async () => {
    const r = repo();
    const id = await driveWith(r, [pos(T0, 100), pos(T0 + MIN, 105)]);
    expect((await r.closeDrive(id)).deleted).toBe(false);
    db.sqlite.prepare("UPDATE positions SET odometer = 100").run();
    expect((await r.closeDrive(id)).deleted).toBe(true);
  });
});

/** A session's samples, one a minute: energy counter `energy(i)`, battery 50 + i. */
function samples(count: number, energy: (i: number) => number = (i) => i * 0.5, at = T0): ChargeAttrs[] {
  return Array.from({ length: count }, (_, i) =>
    createCharge(
      charging({
        at: at + i * MIN,
        chargeEnergyAdded: energy(i),
        batteryLevel: 50 + i,
        idealRange: 150 + i * 2,
      }),
    ),
  );
}

const session = (id: number) =>
  db.row<Record<string, number | null>>("SELECT * FROM charging_processes WHERE id = ?", id);

describe("charging sessions", () => {
  it("E20: 21 samples a minute apart, 0 → 10 kWh, 50 → 70 %: every total", async () => {
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(id, samples(21));
    const result = await r.completeChargingProcess(id);
    expect(result).toEqual({ energyAdded: 10, durationMin: 20 });
    const row = session(id)!;
    expect(row).toMatchObject({
      charge_energy_added: 10,
      duration_min: 20,
      start_battery_level: 50,
      end_battery_level: 70,
      end_date_at: T0 + 20 * MIN,
      outside_temp_avg: 12.5,
    });
    expect(row.charge_energy_used!).toBeGreaterThan(0);
  });

  it("E21: an opened session points at a position dated at its start", async () => {
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    expect(
      db.row(
        "SELECT p.date_at FROM charging_processes cp JOIN positions p ON p.id = cp.position_id WHERE cp.id = ?",
        id,
      ),
    ).toEqual({ date_at: T0 });
  });

  it("E22: a per-kWh place with a session fee prices the completed session", async () => {
    db.sqlite
      .prepare(
        "INSERT INTO geofences (id, name, latitude, longitude, radius, billing_type, cost_per_unit, session_fee_cents, inserted_at, updated_at) " +
          "VALUES (1, 'Home', 52.52, 13.405, 200, 'per_kwh', 0.3, 100, 0, 0)",
      )
      .run();
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(id, samples(21));
    await r.completeChargingProcess(id);
    const row = session(id)!;
    expect(row.geofence_id).toBe(1);
    expect(row.cost_cents).toBe(Math.round(Math.max(10, row.charge_energy_used!) * 0.3 * 100) + 100);
  });

  it("E23: a session with no samples ends at its start, energy NULL", async () => {
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    expect(await r.completeChargingProcess(id)).toEqual({ energyAdded: null, durationMin: null });
    expect(session(id)).toMatchObject({ end_date_at: T0, charge_energy_added: null });
  });

  it("E24: opened with a first sample; a refused sample takes the session and position with it", async () => {
    const r = repo();
    const first = createCharge(charging({ at: T0, chargeEnergyAdded: 0.2 }));
    await r.openChargingProcess(T0, createPosition(charging({ at: T0 })), null, first);
    expect([db.count("charging_processes"), db.count("positions"), db.count("charges")]).toEqual([1, 1, 1]);
    const refused = { ...first, date_at: null as unknown as number };
    await expect(
      r.openChargingProcess(T0 + 1, createPosition(charging({ at: T0 + 1 })), null, refused),
    ).rejects.toThrow();
    expect([db.count("charging_processes"), db.count("positions"), db.count("charges")]).toEqual([1, 1, 1]);
  });

  it("E25: the start span survives only when the first sample already shows energy; q ≥ t gives no span", async () => {
    const r = repo();
    const q = T0 - 90_000;
    const fresh = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })), q, samples(1)[0]);
    expect(session(fresh)).toMatchObject({ start_after_at: q, start_before_at: T0 });
    await r.insertCharges(fresh, samples(3).slice(1));
    await r.completeChargingProcess(fresh);
    expect(session(fresh)).toMatchObject({ start_after_at: null, start_before_at: null });

    const underWay = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })), q, samples(1, () => 0.3)[0]);
    await r.insertCharges(underWay, samples(3, (i) => 0.3 + i).slice(1));
    await r.completeChargingProcess(underWay);
    expect(session(underWay)).toMatchObject({ start_after_at: q, start_before_at: T0 });

    const late = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })), T0 + 1);
    expect(session(late)).toMatchObject({ start_after_at: null, start_before_at: null });
  });

  it("E26: a seen-over time later than the last sample becomes end_before_at; an earlier one does not", async () => {
    const r = repo();
    const a = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(a, samples(3));
    await r.completeChargingProcess(a, T0 + 10 * MIN);
    expect(session(a)!.end_before_at).toBe(T0 + 10 * MIN);
    const b = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(b, samples(3));
    await r.completeChargingProcess(b, T0 + MIN);
    expect(session(b)!.end_before_at).toBeNull();
  });

  it("E27: an open session from last year with 21 samples ends at its last sample with energy added", async () => {
    const r = repo();
    const start = T0 - 365 * 24 * 60 * MIN;
    const id = await r.openChargingProcess(start, createPosition(charging({ at: start })));
    await r.insertCharges(id, samples(21, undefined, start));
    await r.completeChargingProcess(id);
    expect(session(id)!.end_date_at).toBe(start + 20 * MIN);
    expect(session(id)!.charge_energy_added!).toBeGreaterThan(0);
  });

  it("E28: three samples 30 h old end it at start + 2 min", async () => {
    const r = repo();
    const start = T0 - 30 * 60 * MIN;
    const id = await r.openChargingProcess(start, createPosition(charging({ at: start })));
    await r.insertCharges(id, samples(3, undefined, start));
    await r.completeChargingProcess(id);
    expect(session(id)!.end_date_at).toBe(start + 2 * MIN);
  });

  it("E29: a session nobody saw, 40 → 70 % over 3 h from a = T0", async () => {
    const r = repo();
    await r.synthesizeChargingProcess(
      createPosition(parked({ at: T0 })),
      [
        createCharge(charging({ at: T0, batteryLevel: 40 })),
        createCharge(charging({ at: T0 + 3 * 60 * MIN, batteryLevel: 70 })),
      ],
      T0,
    );
    expect(db.row("SELECT * FROM charging_processes")).toMatchObject({
      reconstructed: 1,
      duration_min: null,
      start_date_at: T0,
      start_after_at: T0,
      end_after_at: T0,
      end_date_at: T0 + 3 * 60 * MIN,
      start_before_at: T0 + 3 * 60 * MIN,
      end_before_at: T0 + 3 * 60 * MIN,
      start_battery_level: 40,
      end_battery_level: 70,
    });
    expect(db.count("charges")).toBe(2);
    expect(db.count("positions")).toBe(1);
  });

  it("E41 (A1): with 3 sessions and 50 samples already stored, a session nobody saw gets exactly its own 2 samples", async () => {
    const r = repo();
    for (const [i, count] of [20, 20, 10].entries()) {
      const id = await r.openChargingProcess(T0 + i * 3_600_000, createPosition(charging({ at: T0 })));
      await r.insertCharges(id, samples(count, undefined, T0 + i * 3_600_000));
    }
    const before = db.rows("SELECT charging_process_id, COUNT(*) AS n FROM charges GROUP BY charging_process_id");
    expect(db.count("charges")).toBe(50);

    await r.synthesizeChargingProcess(
      createPosition(parked({ at: T0 + 9 * 3_600_000 })),
      [
        createCharge(charging({ at: T0 + 9 * 3_600_000, batteryLevel: 40 })),
        createCharge(charging({ at: T0 + 10 * 3_600_000, batteryLevel: 60 })),
      ],
      T0 + 9 * 3_600_000,
    );
    const created = db.rows<{ id: number }>("SELECT id FROM charging_processes WHERE reconstructed = 1");
    expect(created).toHaveLength(1);
    expect(db.count("charges", "charging_process_id = ?", created[0]!.id)).toBe(2);
    expect(db.count("charges")).toBe(52);
    expect(
      db.rows(
        "SELECT charging_process_id, COUNT(*) AS n FROM charges WHERE charging_process_id <> ? GROUP BY charging_process_id",
        created[0]!.id,
      ),
    ).toEqual(before);
  });

  it("E43 (C3): an open session's start position is stored once when a parked reading at the same place is written", async () => {
    const r = repo();
    const start = createPosition(charging({ at: T0 }));
    const id = await r.openChargingProcess(T0, start, null, createCharge(charging({ at: T0 })));
    await r.insertPositions([{ driveId: null, attrs: createPosition(parked({ at: T0 })) }]);
    expect(db.count("positions", "date_at = ?", T0)).toBe(1);
    expect(
      db.row(
        "SELECT p.date_at FROM charging_processes cp JOIN positions p ON p.id = cp.position_id WHERE cp.id = ?",
        id,
      ),
    ).toEqual({
      date_at: T0,
    });
    // A later reading at the same place is a position of its own.
    await r.insertPositions([{ driveId: null, attrs: createPosition(parked({ at: T0 + MIN })) }]);
    expect(db.count("positions")).toBe(2);
  });

  it("E30: deleting a session deletes its samples", async () => {
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(id, samples(4));
    db.sqlite.prepare("DELETE FROM charging_processes WHERE id = ?").run(id);
    expect(db.count("charges")).toBe(0);
  });

  it("R11: adding no samples writes nothing", async () => {
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(id, []);
    expect(db.count("charges")).toBe(0);
  });
});

describe("software updates", () => {
  it("E31: opened at T0, finished as 2024.20.1 at T0+30 min", async () => {
    const r = repo();
    const id = await r.openUpdate(T0);
    await r.finishUpdate(id, "2024.20.1", T0 + 30 * MIN);
    expect(db.row("SELECT version, end_date_at FROM updates")).toEqual({
      version: "2024.20.1",
      end_date_at: T0 + 30 * MIN,
    });
  });

  it("E32: opened then cancelled: no row", async () => {
    const r = repo();
    await r.cancelUpdate(await r.openUpdate(T0));
    expect(db.count("updates")).toBe(0);
  });

  it("E33: finished before its start ends at its start; the sweep's finish keeps the version", async () => {
    const r = repo();
    const id = await r.openUpdate(T0);
    await r.finishUpdate(id, null, T0 - MIN);
    expect(db.row("SELECT version, end_date_at FROM updates")).toEqual({ version: null, end_date_at: T0 });
    const swept = await r.openUpdate(T0 + MIN);
    await r.finishUpdate(swept, "2026.20.1", T0 + MIN);
    expect(db.row("SELECT version, end_date_at FROM updates WHERE id = ?", swept)).toEqual({
      version: "2026.20.1",
      end_date_at: T0 + MIN,
    });
  });
});

describe("efficiency", () => {
  function insertSession(
    i: number,
    { kwh = 15, minutes = 60, end = 80, start = 100, finish = 200, reconstructed = 0, kind = "rated" } = {},
  ) {
    db.sqlite
      .prepare(
        `INSERT INTO charging_processes (car_id, start_date_at, charge_energy_added, duration_min, end_battery_level, ` +
          `start_${kind}_range_km, end_${kind}_range_km, reconstructed) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(CAR, T0 + i * 86_400_000, kwh, minutes, end, start, finish, reconstructed);
  }
  const efficiency = () => db.row<{ efficiency: number | null }>("SELECT efficiency FROM cars")!.efficiency;

  it("E34: eight sessions of 15 kWh over 100 → 200 km rated: 0.15", async () => {
    for (let i = 0; i < 8; i++) insertSession(i);
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeCloseTo(0.15, 10);
  });

  it("E35: one such session: stays NULL", async () => {
    insertSession(0);
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeNull();
  });

  it("E36: three at 0.15, four with no gain and four that lost range: 0.15", async () => {
    for (let i = 0; i < 3; i++) insertSession(i);
    for (let i = 3; i < 7; i++) insertSession(i, { start: 150, finish: 150 });
    for (let i = 7; i < 11; i++) insertSession(i, { start: 200, finish: 100 });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeCloseTo(0.15, 10);
  });

  it("E37: eight reconstructed sessions: stays NULL", async () => {
    for (let i = 0; i < 8; i++) insertSession(i, { reconstructed: 1 });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeNull();
  });

  it("E38: eight sessions of 5 min ending at 99 %: stays NULL", async () => {
    for (let i = 0; i < 8; i++) insertSession(i, { minutes: 5, end: 99 });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeNull();
  });

  it("E39: ideal ranges only, rated preferred: NULL; with ideal preferred: 0.15", async () => {
    for (let i = 0; i < 8; i++) insertSession(i, { kind: "ideal" });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeNull();
    db.sqlite.prepare("UPDATE settings SET preferred_range = 'ideal' WHERE id = 1").run();
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeCloseTo(0.15, 10);
  });

  it("E40: a stored 0.15 stays when the sessions no longer meet any level", async () => {
    db.sqlite.prepare("UPDATE cars SET efficiency = 0.15").run();
    insertSession(0, { kwh: 11 });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBe(0.15);
  });

  it("R18: the levels, in order: 5 decimals × 8, 4 × 5, 3 × 3, 2 × 2", () => {
    expect(modalEfficiency(Array(8).fill(0.123456))).toBeCloseTo(0.12346, 10);
    expect(modalEfficiency([...Array(5).fill(0.12341), 0.12342, 0.12343])).toBeCloseTo(0.1234, 10);
    expect(modalEfficiency([0.1231, 0.1232, 0.1229])).toBeCloseTo(0.123, 10);
    expect(modalEfficiency([0.151, 0.149])).toBeCloseTo(0.15, 10);
    expect(modalEfficiency([0.1, 0.2])).toBeNull();
  });

  it("E42 (B2): two values tie with the same count: the smaller one is stored", async () => {
    // Three sessions at 0.2 kWh/km and three at 0.15: the (3, 3) level ties.
    for (let i = 0; i < 3; i++) insertSession(i, { kwh: 20 });
    for (let i = 3; i < 6; i++) insertSession(i, { kwh: 15 });
    await repo().recalculateEfficiency();
    expect(efficiency()).toBeCloseTo(0.15, 10);
    expect(modalEfficiency([0.2, 0.2, 0.15, 0.15])).toBeCloseTo(0.15, 10);
  });

  it("R12: completing a session with samples recalculates the efficiency", async () => {
    for (let i = 0; i < 7; i++) insertSession(i, { kwh: 20, start: 100, finish: 300 });
    const r = repo();
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    // 20 kWh over 200 km: the eighth vote for 0.1.
    await r.insertCharges(
      id,
      Array.from({ length: 21 }, (_, i) => ({
        ...createCharge(charging({ at: T0 + i * MIN, chargeEnergyAdded: i, batteryLevel: 50 })),
        rated_battery_range_km: 100 + i * 10,
      })),
    );
    await r.completeChargingProcess(id);
    expect(efficiency()).toBeCloseTo(0.1, 10);
  });
});

describe("PR #54 review regressions", () => {
  it("insertPositions with 150 distinct parked timestamps never exceeds D1's 100 bound-parameter cap", async () => {
    const INNER = Symbol("inner");
    let maxParams = 0;
    const wrap = (stmt: ReturnType<typeof db.db.prepare>): ReturnType<typeof db.db.prepare> =>
      ({
        [INNER]: stmt,
        bind(...values: unknown[]) {
          maxParams = Math.max(maxParams, values.length);
          if (values.length > 100) throw new Error(`D1_ERROR: too many SQL variables (${values.length})`);
          return wrap(stmt.bind(...values));
        },
        first: (...a: unknown[]) => (stmt.first as (...x: unknown[]) => Promise<unknown>)(...a),
        all: () => stmt.all(),
        run: () => stmt.run(),
      }) as unknown as ReturnType<typeof db.db.prepare>;
    const bounded = {
      prepare: (sql: string) => wrap(db.db.prepare(sql)),
      batch: (stmts: unknown[]) =>
        db.db.batch(stmts.map((s) => (s as Record<symbol, ReturnType<typeof db.db.prepare>>)[INNER] ?? s) as never),
    } as typeof db.db;
    const r = new Repo(bounded, CAR);
    await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    const rows = Array.from({ length: 150 }, (_, i) => ({
      driveId: null,
      attrs: createPosition(parked({ at: T0 + (i + 1) * MIN })),
    }));
    const written = await r.writePositions(rows);
    expect(written.written).toBe(150);
    expect(maxParams).toBeLessThanOrEqual(100);
  });

  it("best-effort follow-up writes use bestEffortDb instead of poisoning primary db failure tallies", async () => {
    const INNER = Symbol("inner");
    let primaryFailures = 0;
    const failingBestEffort = {
      prepare(sql: string) {
        const inner = db.db.prepare(sql);
        const fail = () => Promise.reject(new Error("best-effort write failed"));
        const wrap = (stmt: ReturnType<typeof db.db.prepare>): ReturnType<typeof db.db.prepare> =>
          ({
            bind: (...v: unknown[]) => wrap(stmt.bind(...v)),
            first: (...a: unknown[]) =>
              /^\s*(INSERT|UPDATE|DELETE)/i.test(sql)
                ? fail()
                : (stmt.first as (...x: unknown[]) => Promise<unknown>)(...a),
            all: () => (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) ? fail() : stmt.all()),
            run: () => (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) ? fail() : stmt.run()),
          }) as unknown as ReturnType<typeof db.db.prepare>;
        return wrap(inner);
      },
      batch: () => Promise.reject(new Error("best-effort batch failed")),
    } as unknown as typeof db.db;
    const wrapPrimary = (stmt: ReturnType<typeof db.db.prepare>): ReturnType<typeof db.db.prepare> =>
      ({
        [INNER]: stmt,
        bind: (...v: unknown[]) => wrapPrimary(stmt.bind(...v)),
        first: (...a: unknown[]) =>
          (stmt.first as (...x: unknown[]) => Promise<unknown>)(...a).catch((e) => {
            primaryFailures++;
            throw e;
          }),
        all: () =>
          stmt.all().catch((e) => {
            primaryFailures++;
            throw e;
          }),
        run: () =>
          stmt.run().catch((e) => {
            primaryFailures++;
            throw e;
          }),
      }) as unknown as ReturnType<typeof db.db.prepare>;
    const countedPrimary = {
      prepare: (sql: string) => wrapPrimary(db.db.prepare(sql)),
      batch: (stmts: unknown[]) =>
        db.db
          .batch(stmts.map((s) => (s as Record<symbol, ReturnType<typeof db.db.prepare>>)[INNER] ?? s) as never)
          .catch((e) => {
            primaryFailures++;
            throw e;
          }),
    } as typeof db.db;
    const r = new Repo(countedPrimary, CAR, undefined, undefined, failingBestEffort);
    const id = await r.openChargingProcess(T0, createPosition(charging({ at: T0 })));
    await r.insertCharges(id, [
      createCharge(charging({ at: T0 + MIN, chargeEnergyAdded: 1 })),
      createCharge(charging({ at: T0 + 15 * MIN, chargeEnergyAdded: 12 })),
    ]);
    await r.completeChargingProcess(id);
    expect(primaryFailures).toBe(0);
    expect(db.row("SELECT end_date_at FROM charging_processes WHERE id = ?", id)).toEqual({
      end_date_at: T0 + 15 * MIN,
    });
  });
});
