import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedComparableDrive } from "../../../../test/seed";
import { driveStats, efficiencyStats } from "./drives";

const CAR_ID = 63;
const T = 1_780_000_000_000;
const DAY = 86_400_000;
const WINDOW = { from: T - DAY, to: T + 30 * DAY, carId: CAR_ID, preferredRange: "rated" as const };

/** A finished session in the window with the two energy figures as given. */
async function session(at: number, added: number | null, used: number | null) {
  await env.DB.prepare(
    "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, charge_energy_used) " +
      "VALUES (?, ?, ?, ?, ?)",
  )
    .bind(CAR_ID, at, at + 3_600_000, added, used)
    .run();
}

describe("efficiencyStats", () => {
  beforeEach(async () => {
    // 0.15 kWh per km of range: 40 km of range is 6 kWh, 50 km is 7.5 kWh.
    await resetLoggedCar(CAR_ID, { efficiency: 0.15 });
    await seedComparableDrive(CAR_ID, { at: T, distance: 40, durationMin: 30, speedMax: 90, rangeUsed: 40 });
    await seedComparableDrive(CAR_ID, { at: T + DAY, distance: 60, durationMin: 40, speedMax: 110, rangeUsed: 50 });
  });

  it("measures charging loss only off sessions that report both ends, ignoring one that added 0", async () => {
    await session(T + 2 * DAY, 10, 11);
    // The pack counter never moved while the wall gave 5 kWh: not a 100% loss.
    await session(T + 3 * DAY, 0, 5);

    const stats = await efficiencyStats(env.DB, WINDOW);
    expect(stats.distanceKm).toBe(100);
    expect(stats.netKwhPer100km).toBeCloseTo(13.5, 9);
    expect(stats.chargingLossShare).toBeCloseTo(1 - 10 / 11, 9);
    // Everything the wall gave still counts towards what a kilometre cost.
    expect(stats.grossKwhPer100km).toBeCloseTo(16, 9);
  });

  it("estimates the wall energy of a session that reported only the pack side from the measured loss", async () => {
    await session(T + 2 * DAY, 10, 11);
    await session(T + 3 * DAY, 20, null);

    const stats = await efficiencyStats(env.DB, WINDOW);
    expect(stats.chargingLossShare).toBeCloseTo(1 - 10 / 11, 9);
    expect(stats.grossKwhPer100km).toBeCloseTo(11 + 20 * 1.1, 9);
  });

  it("has no loss figure when no session reports both ends", async () => {
    await session(T + 2 * DAY, 0, 5);
    const stats = await efficiencyStats(env.DB, WINDOW);
    expect(stats.chargingLossShare).toBeNull();
    expect(stats.grossKwhPer100km).toBeCloseTo(5, 9);
  });

  it("bands consumption by outside temperature, a frosty drive below zero rather than with the mild ones", async () => {
    const ids = await env.DB.prepare("SELECT id FROM drives WHERE car_id = ? ORDER BY start_date_at")
      .bind(CAR_ID)
      .all<{ id: number }>();
    await env.DB.prepare("UPDATE drives SET outside_temp_avg = -3 WHERE id = ?").bind(ids.results[0]!.id).run();
    await env.DB.prepare("UPDATE drives SET outside_temp_avg = 7 WHERE id = ?").bind(ids.results[1]!.id).run();

    const stats = await efficiencyStats(env.DB, WINDOW);
    expect(stats.bands).toEqual([
      { fromCelsius: -5, drives: 1, distanceKm: 40, consumptionKwhPer100km: expect.closeTo(15, 9) },
      { fromCelsius: 5, drives: 1, distanceKm: 60, consumptionKwhPer100km: expect.closeTo(12.5, 9) },
    ]);
  });
});

describe("driveStats", () => {
  beforeEach(() => resetLoggedCar(CAR_ID, { efficiency: 0.15 }));

  it("totals the window's drives and extrapolates over the span they cover", async () => {
    await seedComparableDrive(CAR_ID, { at: T, distance: 10, durationMin: 10, speedMax: 50, rangeUsed: 10 });
    await seedComparableDrive(CAR_ID, { at: T + DAY, distance: 60, durationMin: 50, speedMax: 130, rangeUsed: 60 });
    await seedComparableDrive(CAR_ID, { at: T + 4 * DAY, distance: 20, durationMin: 10, speedMax: 70, rangeUsed: 20 });
    // Outside the window: counted nowhere.
    await seedComparableDrive(CAR_ID, {
      at: T - 5 * DAY,
      distance: 500,
      durationMin: 300,
      speedMax: 200,
      rangeUsed: 0,
    });

    const stats = await driveStats(env.DB, WINDOW);
    const observedDays = 4 + 10 / (24 * 60);
    expect(stats).toMatchObject({ count: 3, distanceKm: 90, medianDistanceKm: 20, maxSpeedKmh: 130 });
    expect(stats.observedDays).toBeCloseTo(observedDays, 9);
    expect(stats.distancePerDayKm).toBeCloseTo(90 / observedDays, 9);
    expect(stats.energyPerDayKwh).toBeCloseTo((90 * 0.15) / observedDays, 9);
    expect(stats.projectedAnnualKm).toBeCloseTo((90 / observedDays) * 365.25, 6);
  });

  it("gives no rate for drives that all fall inside one day", async () => {
    await seedComparableDrive(CAR_ID, { at: T, distance: 10, durationMin: 10, speedMax: 50, rangeUsed: 10 });
    await seedComparableDrive(CAR_ID, {
      at: T + 3_600_000,
      distance: 12,
      durationMin: 10,
      speedMax: 50,
      rangeUsed: 10,
    });

    const stats = await driveStats(env.DB, WINDOW);
    expect(stats).toMatchObject({ count: 2, distanceKm: 22, observedDays: null, projectedMonthlyKm: null });
  });

  it("is empty, not zero, for a window with no drives", async () => {
    const stats = await driveStats(env.DB, WINDOW);
    expect(stats).toMatchObject({ count: 0, distanceKm: null, medianDistanceKm: null, maxSpeedKmh: null });
    expect(stats.topDestinations).toEqual([]);
  });
});
