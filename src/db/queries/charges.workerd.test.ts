import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../test/seed";
import { getCharge } from "./charges";

const CAR_ID = 48;
const T = 1_780_000_000_000;

describe("a charge's connector", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID);
  });

  it("is the type most samples reported, never the gaps between them", async () => {
    const cp = await env.DB.prepare(
      `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added)
       VALUES (?, ?, ?, 20) RETURNING id`,
    )
      .bind(CAR_ID, T, T + 3_600_000)
      .first<{ id: number }>();
    // More samples without a type than with one.
    const types = ["CCS", null, null, null, "CCS"];
    for (const [i, type] of types.entries()) {
      await env.DB.prepare(
        `INSERT INTO charges (charging_process_id, date_at, battery_level, charge_energy_added, charger_power,
                              ideal_battery_range_km, fast_charger_type)
         VALUES (?, ?, 50, ?, 100, 200, ?)`,
      )
        .bind(cp!.id, T + i * 60_000, i, type)
        .run();
    }
    expect((await getCharge(env.DB, cp!.id, "rated"))?.chargerType).toBe("CCS");
  });
});
