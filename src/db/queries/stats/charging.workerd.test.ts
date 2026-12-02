import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../../test/seed";
import { zonedTimeToUtc } from "../../../../shared/timeBuckets";
import { chargingStats } from "./charging";

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";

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
