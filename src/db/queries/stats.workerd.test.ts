import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../test/seed";
import { zonedTimeToUtc } from "../../../shared/timeBuckets";
import { batteryHealth, chargingStats, periodStats, updateHistory, vampireDrain } from "./stats";
import type { SqlDatabase } from "../../platform/ports";

/**
 * `periodStats` used to run two queries for every bucket it returned, so asking for
 * a year by day meant seven hundred and thirty round trips to D1. It groups the
 * buckets in SQL now. The behavioural tests live in src/api/stats.test.ts, which
 * goes through the router; what is pinned here is the cost, because that is the
 * part a later refactor can quietly undo without any assertion noticing.
 */

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";

/** Counts how many statements a body prepares against the database. */
function counting(db: SqlDatabase): { db: SqlDatabase; prepared: () => number } {
  let prepared = 0;
  const proxy = new Proxy(db, {
    get(target, property, receiver) {
      if (property === "prepare") {
        return (sql: string) => {
          prepared++;
          return target.prepare(sql);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: proxy, prepared: () => prepared };
}

async function addDrive(at: number, distance: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO drives (car_id, start_date_at, end_date_at, distance, duration_min,
                         start_rated_range_km, end_rated_range_km)
     VALUES (?, ?, ?, ?, 30, 300, 290)`,
  )
    .bind(CAR_ID, at, at + 1_800_000, distance)
    .run();
}

async function addCharge(at: number, addedKwh: number, usedKwh: number): Promise<void> {
  await env.DB.prepare(
    `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, charge_energy_used)
     VALUES (?, ?, ?, ?, ?)`,
  )
    .bind(CAR_ID, at, at + 1_800_000, addedKwh, usedKwh)
    .run();
}

const options = (from: number, to: number, period: "day" | "month" | "year") =>
  ({ from, to, period, timezone: BERLIN, preferredRange: "rated" }) as const;

describe("period statistics cost", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { timezone: BERLIN, efficiency: 0.15 });
  });

  it("takes the same two queries for one bucket as for hundreds", async () => {
    const oneDay = counting(env.DB);
    await periodStats(
      oneDay.db,
      options(zonedTimeToUtc(BERLIN, 2026, 7, 1, 0), zonedTimeToUtc(BERLIN, 2026, 7, 2, 0), "day"),
    );

    const oneYear = counting(env.DB);
    const result = await periodStats(
      oneYear.db,
      options(zonedTimeToUtc(BERLIN, 2026, 1, 1, 0), zonedTimeToUtc(BERLIN, 2026, 12, 31, 0), "day"),
    );

    expect(result.buckets.length).toBeGreaterThan(360);
    expect(oneDay.prepared()).toBe(2);
    expect(oneYear.prepared()).toBe(2);
  });

  it("still totals correctly across hundreds of buckets", async () => {
    await addDrive(zonedTimeToUtc(BERLIN, 2026, 1, 15, 12), 100);
    await addDrive(zonedTimeToUtc(BERLIN, 2026, 6, 20, 12), 50);
    await addDrive(zonedTimeToUtc(BERLIN, 2026, 12, 24, 12), 25);

    const result = await periodStats(
      env.DB,
      options(zonedTimeToUtc(BERLIN, 2026, 1, 1, 0), zonedTimeToUtc(BERLIN, 2026, 12, 31, 0), "day"),
    );

    const byKey = new Map(result.buckets.map((b) => [b.key, b]));
    expect(byKey.get("2026-01-15")?.driveCount).toBe(1);
    expect(byKey.get("2026-01-15")?.distanceKm).toBeCloseTo(100, 5);
    expect(byKey.get("2026-06-20")?.distanceKm).toBeCloseTo(50, 5);
    expect(byKey.get("2026-12-24")?.distanceKm).toBeCloseTo(25, 5);
    // Every other day is present and empty rather than missing.
    expect(byKey.get("2026-03-03")?.driveCount).toBe(0);
    expect(byKey.get("2026-03-03")?.distanceKm).toBeNull();
    expect(result.buckets.reduce((sum, b) => sum + b.driveCount, 0)).toBe(3);
  });

  it("reports one charged-energy total however the sessions are grouped", async () => {
    // Two sessions on opposite sides of the year where the two energy figures
    // disagree in opposite directions: the pack drew more than the wall added on
    // one, less on the other. Summing the per-session maxima gives 20 + 30 = 50.
    // Taking max(Σadded, Σused) per bucket — the old rule — gives max(40, 25) = 40
    // for a single year bucket but 20 + 30 = 50 for two month buckets, so the same
    // sessions read back two different totals depending on the grouping.
    await addCharge(zonedTimeToUtc(BERLIN, 2026, 1, 15, 12), 10, 20);
    await addCharge(zonedTimeToUtc(BERLIN, 2026, 7, 20, 12), 30, 5);

    const from = zonedTimeToUtc(BERLIN, 2026, 1, 1, 0);
    const to = zonedTimeToUtc(BERLIN, 2026, 12, 31, 0);
    const total = async (period: "day" | "month" | "year") =>
      (await periodStats(env.DB, options(from, to, period))).buckets.reduce(
        (sum, b) => sum + (b.energyChargedKwh ?? 0),
        0,
      );

    expect(await total("year")).toBeCloseTo(50, 5);
    expect(await total("month")).toBeCloseTo(50, 5);
    expect(await total("day")).toBeCloseTo(50, 5);

    // Each session lands in its own bucket at its own per-session maximum, and the
    // months that hold nothing report null energy rather than a phantom 0 kWh.
    const months = await periodStats(env.DB, options(from, to, "month"));
    const withEnergy = months.buckets.filter((b) => b.energyChargedKwh != null);
    expect(withEnergy.map((b) => b.energyChargedKwh).sort((a, b) => a! - b!)).toEqual([20, 30]);
    expect(months.buckets.every((b) => b.chargeCount > 0 || b.energyChargedKwh === null)).toBe(true);
  });

  it("counts a session that moved no energy as neither a charge nor kilowatt-hours", async () => {
    // Plugged in, nothing drawn — excluded from the roll-ups everywhere else, so it
    // must not pad the charge count or the energy here either.
    await addCharge(zonedTimeToUtc(BERLIN, 2026, 3, 10, 12), 12, 13);
    await addCharge(zonedTimeToUtc(BERLIN, 2026, 3, 11, 12), 0, 0);

    const result = await periodStats(
      env.DB,
      options(zonedTimeToUtc(BERLIN, 2026, 3, 1, 0), zonedTimeToUtc(BERLIN, 2026, 4, 1, 0), "month"),
    );
    const march = result.buckets.find((b) => (b.energyChargedKwh ?? 0) > 0);
    expect(march?.chargeCount).toBe(1);
    expect(march?.energyChargedKwh).toBeCloseTo(13, 5);
  });

  it("asks nothing at all when the range is inverted", async () => {
    const counted = counting(env.DB);
    const result = await periodStats(
      counted.db,
      options(zonedTimeToUtc(BERLIN, 2026, 7, 10, 0), zonedTimeToUtc(BERLIN, 2026, 7, 1, 0), "month"),
    );
    expect(result.buckets).toEqual([]);
    expect(counted.prepared()).toBe(0);
  });
});

describe("vampire drain", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { timezone: BERLIN });
  });

  const H = 3_600_000;

  async function position(at: number, range: number | null, soc: number | null, driveId: number | null = null) {
    const row = await env.DB.prepare(
      "INSERT INTO positions (car_id, drive_id, date_at, rated_battery_range_km, battery_level, odometer) " +
        "VALUES (?, ?, ?, ?, ?, 1000) RETURNING id",
    )
      .bind(CAR_ID, driveId, at, range, soc)
      .first<{ id: number }>();
    return row!.id;
  }

  async function drive(from: number, to: number, startPos: number | null, endPos: number | null, origin = 0) {
    await env.DB.prepare(
      `INSERT INTO drives (car_id, start_date_at, end_date_at, start_position_id, end_position_id, origin_reconstructed)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
      .bind(CAR_ID, from, to, startPos, endPos, origin)
      .run();
  }

  it("keeps the night before a drive whose origin was reconstructed, ending at the parked reading", async () => {
    const T = zonedTimeToUtc(BERLIN, 2026, 6, 10, 18);
    await drive(T - H, T, null, await position(T, 300, 80));
    // Parked overnight; the next morning's drive was first seen under way and
    // extended back to a synthetic origin with no range.
    await position(T + 12 * H, 294, 79);
    const origin = await position(T + 12 * H + 300_000, null, null);
    await drive(T + 12 * H + 300_000, T + 13 * H, origin, null, 1);

    const result = await vampireDrain(env.DB, { carId: CAR_ID, minHours: 4, preferredRange: "rated" });
    expect(result.periods).toHaveLength(1);
    expect(result.periods[0]!.rangeLostKm).toBeCloseTo(6, 5);
    expect(result.periods[0]!.socLost).toBe(1);
  });
});

describe("DC charging curve", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { timezone: BERLIN });
  });

  async function session(at: number, samples: [level: number, kw: number][], fastCharger: 0 | 1) {
    const cp = await env.DB.prepare(
      `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added)
       VALUES (?, ?, ?, 10) RETURNING id`,
    )
      .bind(CAR_ID, at, at + 3_600_000)
      .first<{ id: number }>();
    for (const [i, [level, kw]] of samples.entries()) {
      // No phase count on either: plenty of AC sessions never report one.
      await env.DB.prepare(
        `INSERT INTO charges (charging_process_id, date_at, battery_level, charge_energy_added, charger_power,
                              charger_phases, ideal_battery_range_km, fast_charger_present)
         VALUES (?, ?, ?, 1, ?, NULL, 200, ?)`,
      )
        .bind(cp!.id, at + i * 60_000, level, kw, fastCharger)
        .run();
    }
  }

  it("draws only sessions the car said were on a fast charger, not every one without phases", async () => {
    const day = zonedTimeToUtc(BERLIN, 2026, 6, 10, 12);
    await session(day, [[22, 120]], 1);
    await session(day + 86_400_000, [[25, 11]], 0);

    const stats = await chargingStats(env.DB, {
      from: zonedTimeToUtc(BERLIN, 2026, 6, 1, 0),
      to: zonedTimeToUtc(BERLIN, 2026, 7, 1, 0),
      carId: CAR_ID,
      timezone: BERLIN,
    });
    expect(stats.dcCurve).toEqual([expect.objectContaining({ band: 20, avgPowerKw: 120, samples: 1 })]);
  });
});

describe("battery health", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { timezone: BERLIN });
  });

  async function session(at: number, energy: number) {
    const row = await env.DB.prepare(
      `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, duration_min,
                                       start_battery_level, end_battery_level)
       VALUES (?, ?, ?, ?, 60, 30, 80) RETURNING id`,
    )
      .bind(CAR_ID, at, at + 3_600_000, energy)
      .first<{ id: number }>();
    return row!.id;
  }

  async function sample(pid: number, at: number, level: number, energy: number, heaterOn = 0) {
    await env.DB.prepare(
      `INSERT INTO charges (charging_process_id, date_at, battery_level, usable_battery_level, charge_energy_added,
                            battery_heater_on, charger_power, ideal_battery_range_km)
       VALUES (?, ?, ?, ?, ?, ?, 11, 200)`,
    )
      .bind(pid, at, level, level, energy, heaterOn)
      .run();
  }

  it("drops a session whose heater came on part-way through a percent", async () => {
    const day = zonedTimeToUtc(BERLIN, 2026, 6, 10, 12);
    const clean = await session(day, 25);
    await sample(clean, day, 30, 0);
    await sample(clean, day + 60_000, 31, 0.5);
    await sample(clean, day + 3_400_000, 79, 24.5);
    await sample(clean, day + 3_500_000, 80, 25);

    const at = day + 86_400_000;
    const heated = await session(at, 30);
    await sample(heated, at, 30, 0);
    await sample(heated, at + 60_000, 31, 0.6);
    // Still 31 %, and the heater has just started: not the level's first sample.
    await sample(heated, at + 120_000, 31, 0.7, 1);
    await sample(heated, at + 3_400_000, 79, 29.4);
    await sample(heated, at + 3_500_000, 80, 30);

    const health = await batteryHealth(env.DB, { carId: CAR_ID, preferredRange: "rated" });
    expect(health.points).toHaveLength(1);
    expect(health.currentCapacityKwh).toBeCloseTo(50, 5);
  });
});

describe("update history", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { timezone: BERLIN });
    await env.DB.prepare(
      "INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0)",
    )
      .bind(CAR_ID + 1, 999, 998, "VIN-OTHER", "Other")
      .run();
  });

  it("counts the days since the same car's previous install, not another car's", async () => {
    const DAY = 86_400_000;
    const T = zonedTimeToUtc(BERLIN, 2026, 6, 1, 12);
    for (const [car, at, version] of [
      [CAR_ID, T, "2026.20"],
      [CAR_ID + 1, T + 5 * DAY, "2026.20"],
      [CAR_ID, T + 30 * DAY, "2026.26"],
    ] as const) {
      await env.DB.prepare("INSERT INTO updates (car_id, start_date_at, end_date_at, version) VALUES (?, ?, ?, ?)")
        .bind(car, at - 1_800_000, at, version)
        .run();
    }
    const history = await updateHistory(env.DB);
    const latest = history.find((u) => u.carId === CAR_ID && u.version === "2026.26")!;
    expect(latest.daysSincePrevious).toBeCloseTo(30, 5);
    expect(history.find((u) => u.carId === CAR_ID + 1)!.daysSincePrevious).toBeNull();
  });
});
