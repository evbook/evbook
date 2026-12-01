import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../../test/seed";
import { zonedTimeToUtc } from "../../../../shared/timeBuckets";
import { batteryHealth } from "./battery";

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";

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
