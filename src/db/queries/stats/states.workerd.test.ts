import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../../test/seed";
import { zonedTimeToUtc } from "../../../../shared/timeBuckets";
import { updateHistory } from "./states";

const CAR_ID = 44;
const BERLIN = "Europe/Berlin";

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
