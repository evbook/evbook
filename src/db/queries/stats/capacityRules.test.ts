import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { runMigrations } from "../../../platform/node/migrate";
import { openSqlite, type LocalSqlite } from "../../../platform/node/sqlite";
import { batteryHealth } from "./battery";
import { capacityFromSpan, isPlausibleCapacity, measurableSessionsWhere, rangeAtFull } from "./capacityRules";

describe("capacityFromSpan", () => {
  it("is energy over span, scaled to 100 points", () => {
    expect(capacityFromSpan(25, 50)).toBe(50);
    expect(capacityFromSpan(4, 50)).toBe(8);
  });
});

describe("isPlausibleCapacity", () => {
  it("is strictly between 10 and 250 kWh (E16)", () => {
    expect(isPlausibleCapacity(8)).toBe(false);
    expect(isPlausibleCapacity(10)).toBe(false);
    expect(isPlausibleCapacity(10.01)).toBe(true);
    expect(isPlausibleCapacity(50)).toBe(true);
    expect(isPlausibleCapacity(249.99)).toBe(true);
    expect(isPlausibleCapacity(250)).toBe(false);
    expect(isPlausibleCapacity(260)).toBe(false);
  });
});

describe("rangeAtFull", () => {
  it("scales the end range to 100 % (E13)", () => {
    expect(rangeAtFull(240, 80)).toBe(300);
  });

  it("is unknown without an end range, or at an end level not above 0 (E17)", () => {
    expect(rangeAtFull(null, 80)).toBeNull();
    expect(rangeAtFull(240, 0)).toBeNull();
    expect(rangeAtFull(240, -5)).toBeNull();
  });
});

// The SQL condition and the battery-health query, on the Node platform's SQLite
// adapter (opened in memory). `battery.workerd.test.ts` and the route's
// battery-health block in `src/api/stats.workerd.test.ts` cover D1.
describe("measurable sessions in the battery-health query", () => {
  const CAR_ID = 7;
  const DAY = 86_400_000;
  const T0 = Date.UTC(2026, 5, 10, 8);
  let local: LocalSqlite;
  let day = 0;

  beforeEach(() => {
    day = 0;
    local = openSqlite(":memory:");
    runMigrations(local.sqlite, "./migrations");
    for (const id of [CAR_ID, CAR_ID + 1]) {
      local.sqlite
        .prepare("INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)")
        .run(id, id * 10, id * 10 + 1, `VIN${id}`, `Car ${id}`);
    }
  });

  afterEach(() => local.close());

  interface Session {
    energy: number | null;
    start: number | null;
    end: number | null;
    endRange?: number | null;
    open?: boolean;
    carId?: number;
  }

  function session(s: Session): number {
    const at = T0 + day++ * DAY;
    const row = local.sqlite
      .prepare(
        "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, " +
          "start_battery_level, end_battery_level, end_rated_range_km) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
      )
      .get(
        s.carId ?? CAR_ID,
        at,
        s.open ? null : at + 3_600_000,
        s.energy,
        s.start,
        s.end,
        s.endRange === undefined ? 240 : s.endRange,
      ) as { id: number };
    return row.id;
  }

  async function measurable(): Promise<number[]> {
    const rows = await local.db
      .prepare(`SELECT id FROM charging_processes WHERE ${measurableSessionsWhere()} ORDER BY id`)
      .bind(CAR_ID)
      .all<{ id: number }>();
    return rows.results.map((r) => r.id);
  }

  const health = () => batteryHealth(local.db, { carId: CAR_ID, preferredRange: "rated" });

  it("measures three clean sessions (E13)", async () => {
    for (let i = 0; i < 3; i++) session({ energy: 25, start: 30, end: 80, endRange: 240 });
    const body = await health();
    expect(body.points).toHaveLength(3);
    expect(body.currentCapacityKwh).toBeCloseTo(50, 5);
    expect(body.currentRangeAt100Km).toBeCloseTo(300, 5);
  });

  it("does not measure a small top-up (E14)", async () => {
    session({ energy: 2, start: 70, end: 75 });
    const body = await health();
    expect(body.points).toHaveLength(0);
    expect(body.currentCapacityKwh).toBeNull();
  });

  it("leaves out exactly 1 kWh, an open session, a missing level and a 4-point span (E15)", async () => {
    const good = session({ energy: 25, start: 30, end: 80 });
    session({ energy: 1, start: 30, end: 80 });
    session({ energy: 25, start: 30, end: 80, open: true });
    session({ energy: 25, start: null, end: 80 });
    session({ energy: 25, start: 30, end: null });
    session({ energy: null, start: 30, end: 80 });
    session({ energy: 25, start: 30, end: 34 });
    const fivePoints = session({ energy: 2.5, start: 30, end: 35 });
    const justOver = session({ energy: 1.01, start: 30, end: 80 });
    session({ energy: 25, start: 30, end: 80, carId: CAR_ID + 1 });
    expect(await measurable()).toEqual([good, fivePoints, justOver]);
  });

  it("gives no point for an implausible capacity (E16)", async () => {
    session({ energy: 4, start: 30, end: 80 });
    session({ energy: 130, start: 30, end: 80 });
    session({ energy: 125, start: 30, end: 80 });
    expect((await measurable()).length).toBe(3);
    expect((await health()).points).toHaveLength(0);
  });

  it("counts a session with no end range, its range at 100 % unknown (E17)", async () => {
    session({ energy: 25, start: 30, end: 80, endRange: null });
    const body = await health();
    expect(body.points).toHaveLength(1);
    expect(body.points[0]!.rangeAt100Km).toBeNull();
    expect(body.currentCapacityKwh).toBeCloseTo(50, 5);
    expect(body.currentRangeAt100Km).toBeNull();
  });
});
