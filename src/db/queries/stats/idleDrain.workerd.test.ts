import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../../test/seed";
import { zonedTimeToUtc } from "../../../../shared/timeBuckets";
import { vampireDrain } from "./idleDrain";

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
