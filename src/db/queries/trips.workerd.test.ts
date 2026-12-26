import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedDrive, seedGeofence } from "../../../test/seed";
import { listTrips } from "./trips";

const CAR_ID = 62;
const T = 1_780_000_000_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** A finished charging session at `at` with the two energy figures as given. */
async function charge(at: number, added: number | null, used: number | null, costCents: number | null = null) {
  await env.DB.prepare(
    "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, charge_energy_used, " +
      "duration_min, start_battery_level, cost_cents) VALUES (?, ?, ?, ?, ?, 30, 40, ?)",
  )
    .bind(CAR_ID, at, at + 30 * 60_000, added, used, costCents)
    .run();
}

describe("listTrips", () => {
  let home: number;
  let coast: number;

  beforeEach(async () => {
    await resetLoggedCar(CAR_ID, { efficiency: 0.15 });
    home = await seedGeofence({ name: "Home", latitude: 52.52, longitude: 13.4 });
    coast = await seedGeofence({ name: "Coast", latitude: 54.1, longitude: 12.1 });
  });

  /** Out to the coast, two hours there, and back home. */
  async function dayAtTheCoast() {
    await seedDrive(CAR_ID, { startAt: T, distance: 50, startLat: 52.52, startGeofenceId: home, endGeofenceId: coast });
    // seedDrive's drives last three minutes: the car reaches the coast at T + 3 min.
    await seedDrive(CAR_ID, {
      startAt: T + 3 * 60_000 + 2 * HOUR,
      distance: 50,
      startLat: 54.1,
      startGeofenceId: coast,
      endGeofenceId: home,
    });
  }

  const window = { carId: CAR_ID, from: T - DAY, to: T + DAY, preferredRange: "rated" as const, now: T + 10 * DAY };

  it("groups two drives with a short stop between them into one trip", async () => {
    await dayAtTheCoast();

    const result = await listTrips(env.DB, window);
    expect(result.trips).toHaveLength(1);
    const trip = result.trips[0]!;
    expect(trip).toMatchObject({
      startAt: T,
      open: false,
      truncated: false,
      driveCount: 2,
      distanceKm: 100,
      startLabel: "Home",
      endLabel: "Home",
      destinationLabel: "Coast",
    });
    // Berlin tracks are outside every camera dataset: no counts at all.
    expect(trip.cameraPassCount).toBeUndefined();
    expect(trip.cameraExceededCount).toBeUndefined();
    expect(trip.legs).toHaveLength(2);
    expect(trip.stops).toHaveLength(1);
    expect(trip.stops[0]).toMatchObject({ label: "Coast", geofenceId: coast, stayedMin: 120 });
    expect(result.tripDistanceKm).toBe(100);
    expect(result.otherDistanceKm).toBeNull();
  });

  it("reports a charge at the stop with the session's energy, the larger of added and used", async () => {
    await dayAtTheCoast();
    const atCoast = T + 3 * 60_000 + 10 * 60_000;
    // The wall figure is the larger one here…
    await charge(atCoast, 20, 23, 900);
    // …and here only what reached the pack was reported.
    await charge(atCoast + HOUR, 8, null);
    // Plugged in, nothing drawn: not a charge.
    await charge(atCoast + HOUR + 40 * 60_000, 0, 0);
    // At home after the trip: not part of it.
    await charge(T + DAY / 2, 30, 33);

    const trip = (await listTrips(env.DB, window)).trips[0]!;
    expect(trip.stops[0]).toMatchObject({ chargeCount: 2, energyKwh: 31, costCents: 900 });
    expect(trip).toMatchObject({ chargeCount: 2, chargedKwh: 31, costCents: 900 });
  });

  /** Replace a seeded drive's track with a straight Cyprus run through a camera at a fixed speed. */
  async function cyprusTrack(driveId: number, at: number, speed: number) {
    await env.DB.prepare("DELETE FROM positions WHERE drive_id = ?").bind(driveId).run();
    let firstId = 0;
    let lastId = 0;
    for (let i = 0; i < 16; i++) {
      const row = await env.DB.prepare(
        "INSERT INTO positions (car_id, drive_id, date_at, latitude, longitude, speed, odometer, battery_level) " +
          "VALUES (?, ?, ?, 34.66297, ?, ?, ?, 80) RETURNING id",
      )
        .bind(CAR_ID, driveId, at + i * 2500, 33.01 + i * 0.001, speed, 1000 + i * 0.0175)
        .first<{ id: number }>();
      if (i === 0) firstId = row!.id;
      lastId = row!.id;
    }
    await env.DB.prepare("UPDATE drives SET start_position_id = ?, end_position_id = ? WHERE id = ?")
      .bind(firstId, lastId, driveId)
      .run();
  }

  it("sums camera passes and exceedances over the trip's drives", async () => {
    const out = await seedDrive(CAR_ID, {
      startAt: T,
      distance: 50,
      startGeofenceId: home,
      endGeofenceId: coast,
    });
    await cyprusTrack(out, T, 63);
    const back = await seedDrive(CAR_ID, {
      startAt: T + 3 * 60_000 + 2 * HOUR,
      distance: 50,
      startGeofenceId: coast,
      endGeofenceId: home,
    });
    await cyprusTrack(back, T + 3 * 60_000 + 2 * HOUR, 40);

    const trip = (await listTrips(env.DB, window)).trips[0]!;
    // One camera crossing per drive; only the 63 km/h leg is past the
    // 57 km/h enforcement threshold at that camera's 50 limit.
    expect(trip.cameraPassCount).toBe(2);
    expect(trip.cameraExceededCount).toBe(1);
  });

  it("does not make a trip of everyday driving that stays short", async () => {
    await seedDrive(CAR_ID, { startAt: T, distance: 10, startGeofenceId: home, endGeofenceId: coast });
    await seedDrive(CAR_ID, {
      startAt: T + 30 * 60_000,
      distance: 10,
      startGeofenceId: coast,
      endGeofenceId: home,
    });

    const result = await listTrips(env.DB, window);
    expect(result.trips).toEqual([]);
    expect(result.otherDistanceKm).toBe(20);
  });
});
