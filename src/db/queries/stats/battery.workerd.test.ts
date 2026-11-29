import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../../test/seed";
import { zonedTimeToUtc } from "../../../../shared/timeBuckets";
import { batteryHealth, vampireDrain } from "./battery";

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";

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
