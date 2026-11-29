import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../test/seed";
import { dataHealth } from "./dataHealth";

const CAR_ID = 46;
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;

describe("data health", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID);
  });

  it("reports the newest sample by time, not the last one written", async () => {
    await env.DB.prepare("INSERT INTO positions (car_id, date_at) VALUES (?, ?)")
      .bind(CAR_ID, NOW - HOUR)
      .run();
    // An import landing afterwards: written last, years older.
    await env.DB.prepare("INSERT INTO positions (car_id, date_at) VALUES (?, ?)")
      .bind(CAR_ID, NOW - 3 * 365 * 24 * HOUR)
      .run();

    expect((await dataHealth(env.DB, undefined, NOW)).lastSampleAt).toBe(NOW - HOUR);
  });

  it("does not call a long charge that is still being sampled truncated", async () => {
    const cp = await env.DB.prepare("INSERT INTO charging_processes (car_id, start_date_at) VALUES (?, ?) RETURNING id")
      .bind(CAR_ID, NOW - 30 * HOUR)
      .first<{ id: number }>();
    await env.DB.prepare(
      "INSERT INTO charges (charging_process_id, date_at, battery_level, charge_energy_added, charger_power, " +
        "ideal_battery_range_km) VALUES (?, ?, 60, 30, 1, 200)",
    )
      .bind(cp!.id, NOW - 10 * 60_000)
      .run();
    expect((await dataHealth(env.DB, CAR_ID, NOW)).truncatedCount).toBe(0);

    await env.DB.prepare("DELETE FROM charges WHERE charging_process_id = ?").bind(cp!.id).run();
    expect((await dataHealth(env.DB, CAR_ID, NOW)).truncatedCount).toBe(1);
  });
});
