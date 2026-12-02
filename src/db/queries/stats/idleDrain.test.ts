import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { zonedTimeToUtc } from "@shared/timeBuckets";
import { runMigrations } from "../../../platform/node/migrate";
import { openSqlite, type LocalSqlite } from "../../../platform/node/sqlite";
import { MAX_IDLE_PERIODS, vampireDrain } from "./idleDrain";

// Runs the statement on the Node platform's SQLite adapter, which this suite can
// open in memory; `idleDrain.workerd.test.ts` covers D1.

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";
const H = 3_600_000;
const MIN = 60_000;

let local: LocalSqlite;

beforeEach(() => {
  local = openSqlite(":memory:");
  runMigrations(local.sqlite, "./migrations");
  local.sqlite
    .prepare("INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)")
    .run(CAR_ID, 440, 441, "VIN44", "Car 44");
});

afterEach(() => local.close());

interface Reading {
  range?: number | null;
  ideal?: number | null;
  soc?: number | null;
  lat?: number | null;
  lon?: number | null;
}

function position(at: number, r: Reading = {}): number {
  const row = local.sqlite
    .prepare(
      "INSERT INTO positions (car_id, date_at, rated_battery_range_km, ideal_battery_range_km, battery_level, latitude, longitude) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
    .get(CAR_ID, at, r.range ?? null, r.ideal ?? null, r.soc ?? null, r.lat ?? null, r.lon ?? null) as { id: number };
  return row.id;
}

function drive(from: number, to: number | null, startPos: number | null, endPos: number | null) {
  local.sqlite
    .prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, start_position_id, end_position_id) VALUES (?, ?, ?, ?, ?)",
    )
    .run(CAR_ID, from, to, startPos, endPos);
}

function chargeSession(at: number) {
  local.sqlite
    .prepare("INSERT INTO charging_processes (car_id, start_date_at, end_date_at) VALUES (?, ?, ?)")
    .run(CAR_ID, at, at + H);
}

const drain = (opts: { minHours?: number; preferredRange?: "rated" | "ideal" } = {}) =>
  vampireDrain(local.db, {
    carId: CAR_ID,
    minHours: opts.minHours ?? 4,
    preferredRange: opts.preferredRange ?? "rated",
  });

/** 08:30 and 20:00 Berlin on 10 June 2026. */
const MORNING = zonedTimeToUtc(BERLIN, 2026, 6, 10, 8) + 30 * MIN;
const EVENING = zonedTimeToUtc(BERLIN, 2026, 6, 10, 20);

/** E1's day: a drive ending 08:30 at 300 km / 80 %, the next starting 20:00 at 292 km / 78 %. */
function e1(opts: { nextAt?: number; endSoc?: number | null; endRange?: number } = {}) {
  const nextAt = opts.nextAt ?? EVENING;
  drive(MORNING - H, MORNING, null, position(MORNING, { range: 300, soc: 80, lat: 52.5, lon: 13.4 }));
  const start = position(nextAt, { range: opts.endRange ?? 292, soc: opts.endSoc === undefined ? 78 : opts.endSoc });
  drive(nextAt, nextAt + H, start, position(nextAt + H, { range: 280, soc: 75 }));
}

describe("vampireDrain", () => {
  it("reports the stretch between two drives (E1)", async () => {
    e1();
    const result = await drain();
    expect(result.periods).toEqual([
      {
        fromAt: MORNING,
        toAt: EVENING,
        hours: 11.5,
        rangeLostKm: 8,
        rangeLostPerHourKm: 8 / 11.5,
        socLost: 2,
        latitude: 52.5,
        longitude: 13.4,
      },
    ]);
    expect(result.averageLossPerHourKm).toBeCloseTo(8 / 11.5, 10);
  });

  it("ends at the last parked reading before a reconstructed origin (E2)", async () => {
    const T = MORNING;
    drive(T - H, T, null, position(T, { range: 300, soc: 80 }));
    position(T + 12 * H, { range: 294, soc: 79 });
    const origin = position(T + 12 * H + 5 * MIN);
    drive(T + 12 * H + 5 * MIN, T + 13 * H, origin, null);
    const result = await drain();
    expect(result.periods).toHaveLength(1);
    expect(result.periods[0]!.rangeLostKm).toBeCloseTo(6, 9);
    expect(result.periods[0]!.socLost).toBe(1);
    expect(result.periods[0]!.hours).toBe(12);
    expect(result.periods[0]!.toAt).toBe(T + 12 * H + 5 * MIN);
  });

  it("needs the readings, not just the stretch, to be minHours apart (E3)", async () => {
    const T = MORNING;
    drive(T - H, T, null, position(T, { range: 300, soc: 80 }));
    position(T + 5 * MIN, { range: 299.9, soc: 80 });
    const origin = position(T + 10 * H);
    drive(T + 10 * H, T + 11 * H, origin, null);
    expect((await drain()).periods).toEqual([]);
  });

  it("drops a stretch in which a charging session starts (E4)", async () => {
    e1();
    chargeSession(MORNING + 4 * H);
    expect((await drain()).periods).toEqual([]);
  });

  it("counts a session starting exactly at either end of the stretch", async () => {
    e1();
    chargeSession(EVENING);
    expect((await drain()).periods).toEqual([]);
  });

  it("ignores a session that started before the stretch", async () => {
    e1();
    chargeSession(MORNING - 2 * H);
    expect((await drain()).periods).toHaveLength(1);
  });

  it("drops a stretch shorter than minHours (E5)", async () => {
    e1({ nextAt: MORNING + 3 * H });
    expect((await drain()).periods).toEqual([]);
  });

  it("needs an end position with a range (E6)", async () => {
    drive(MORNING - H, MORNING, null, null);
    drive(EVENING, EVENING + H, position(EVENING, { range: 292, soc: 78 }), null);
    expect((await drain()).periods).toEqual([]);

    local.sqlite.exec("DELETE FROM drives; DELETE FROM positions;");
    drive(MORNING - H, MORNING, null, position(MORNING, { soc: 80 }));
    drive(EVENING, EVENING + H, position(EVENING, { range: 292, soc: 78 }), null);
    expect((await drain()).periods).toEqual([]);
  });

  it("starts no stretch from a drive still under way (E7)", async () => {
    drive(MORNING - H, null, null, position(MORNING, { range: 300, soc: 80 }));
    position(EVENING, { range: 292, soc: 78 });
    expect((await drain()).periods).toEqual([]);
  });

  it("skips a drive under way when finding the next drive's start", async () => {
    e1();
    // A drive still open in between does not bound the stretch: completed drives only.
    drive(MORNING + 2 * H, null, null, null);
    expect((await drain()).periods).toHaveLength(1);
  });

  it("reads the ideal range when preferred, finding none when only rated is stored (E8)", async () => {
    e1();
    expect((await drain({ preferredRange: "ideal" })).periods).toEqual([]);
  });

  it("reads the ideal range when it is stored", async () => {
    drive(MORNING - H, MORNING, null, position(MORNING, { ideal: 330, soc: 80 }));
    drive(EVENING, EVENING + H, position(EVENING, { ideal: 320, soc: 78 }), null);
    const result = await drain({ preferredRange: "ideal" });
    expect(result.periods[0]!.rangeLostKm).toBe(10);
  });

  it("leaves socLost null when the end reading has no level (E9)", async () => {
    e1({ endSoc: null });
    const [period] = (await drain()).periods;
    expect(period!.socLost).toBeNull();
    expect(period!.rangeLostKm).toBe(8);
    expect(period!.hours).toBe(11.5);
    expect(period!.latitude).toBe(52.5);
  });

  it("reports range gained as a negative loss, and averages it in (E10)", async () => {
    drive(MORNING - H, MORNING, null, position(MORNING, { range: 292, soc: 78 }));
    drive(EVENING, EVENING + H, position(EVENING, { range: 300, soc: 80 }), position(EVENING + H, { range: 290 }));
    drive(EVENING + 6 * H, EVENING + 7 * H, position(EVENING + 6 * H, { range: 284 }), null);
    const result = await drain();
    expect(result.periods.map((p) => p.rangeLostKm)).toEqual([6, -8]);
    expect(result.averageLossPerHourKm).toBeCloseTo((6 / 5 + -8 / 11.5) / 2, 10);
  });

  it("returns the 200 newest of 250 stretches, averaging only those (E11)", async () => {
    const DAY = 24 * H;
    for (let i = 0; i <= 250; i++) {
      const start = MORNING + i * DAY;
      // Each stretch loses i % 7 km over 10 hours, so old and new average differently.
      drive(start, start + H, position(start, { range: 300 }), position(start + H, { range: 300 + (i % 7) }));
    }
    const result = await drain();
    expect(result.periods).toHaveLength(MAX_IDLE_PERIODS);
    expect(result.periods[0]!.fromAt).toBe(MORNING + 249 * DAY + H);
    expect(result.periods[199]!.fromAt).toBe(MORNING + 50 * DAY + H);
    const rates = result.periods.map((p) => p.rangeLostPerHourKm!);
    expect(result.averageLossPerHourKm).toBeCloseTo(rates.reduce((a, b) => a + b, 0) / rates.length, 10);
  });

  it("has no periods and no average without drives (E12)", async () => {
    expect(await drain()).toEqual({ periods: [], averageLossPerHourKm: null });
  });

  it("orders drives starting at the same instant by id", async () => {
    // Two drives start together; the stretch after the second runs to the third.
    drive(MORNING - H, MORNING, null, position(MORNING, { range: 300, soc: 80 }));
    drive(MORNING - H, MORNING - 30 * MIN, null, position(MORNING - 30 * MIN, { range: 310 }));
    drive(EVENING, EVENING + H, position(EVENING, { range: 292, soc: 78 }), null);
    const result = await drain();
    expect(result.periods).toHaveLength(1);
    expect(result.periods[0]!.fromAt).toBe(MORNING - 30 * MIN);
  });

  it("keeps to the car asked for", async () => {
    e1();
    expect((await vampireDrain(local.db, { carId: CAR_ID + 1, minHours: 4, preferredRange: "rated" })).periods).toEqual(
      [],
    );
  });
});
