import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedGeofence } from "../../../../test/seed";
import { placeStats } from "./places";

const CAR_ID = 64;
const OTHER_CAR = 65;
const T = 1_780_000_000_000;
const DAY = 86_400_000;

async function address(
  id: number,
  a: { road?: string; houseNumber?: string; name?: string; city: string; state?: string; country: string },
) {
  await env.DB.prepare(
    "INSERT INTO addresses (id, road, house_number, name, city, state, country, latitude, longitude, inserted_at, updated_at) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, 52.5, 13.4, 0, 0)",
  )
    .bind(id, a.road ?? null, a.houseNumber ?? null, a.name ?? null, a.city, a.state ?? null, a.country)
    .run();
}

/** A drive that arrived at `addressId` (null: never geocoded), finished unless `finished` is false. */
async function arrival(
  at: number,
  addressId: number | null,
  opts: { carId?: number; geofenceId?: number; finished?: boolean } = {},
) {
  await env.DB.prepare(
    "INSERT INTO drives (car_id, start_date_at, end_date_at, end_address_id, end_geofence_id) VALUES (?, ?, ?, ?, ?)",
  )
    .bind(opts.carId ?? CAR_ID, at, opts.finished === false ? null : at + 600_000, addressId, opts.geofenceId ?? null)
    .run();
}

describe("placeStats", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID);
    await env.DB.prepare("INSERT INTO cars (id, vin, inserted_at, updated_at) VALUES (?, 'VIN65', 0, 0)")
      .bind(OTHER_CAR)
      .run();

    await address(1, { road: "Torstraße", houseNumber: "1", city: "Berlin", state: "Berlin", country: "Germany" });
    await address(2, { road: "Hauptstraße", city: "Potsdam", state: "Brandenburg", country: "Germany" });
    await address(3, { name: "Louvre", city: "Paris", country: "France" });
    const home = await seedGeofence({ name: "Home", latitude: 52.5, longitude: 13.4 });

    for (let i = 0; i < 5; i++) await arrival(T + i * DAY, 1, { geofenceId: home });
    await arrival(T + 10 * DAY, 2);
    await arrival(T + 11 * DAY, 2);
    await arrival(T + 12 * DAY, 3);
    // Not visits: a drive still under way, one never geocoded, and another car's.
    await arrival(T + 13 * DAY, 3, { finished: false });
    await arrival(T + 14 * DAY, null);
    await arrival(T + 15 * DAY, 3, { carId: OTHER_CAR });
  });

  it("counts the distinct places arrived at, over finished drives only", async () => {
    const stats = await placeStats(env.DB, CAR_ID);
    // Paris has no state, which is not a state of its own.
    expect(stats.counts).toEqual({ addresses: 3, cities: 3, states: 2, countries: 2 });
  });

  it("ranks cities and countries by arrivals, with the geofences inside each city", async () => {
    const stats = await placeStats(env.DB, CAR_ID);
    expect(stats.topCities).toEqual([
      { label: "Berlin", visits: 5, lastAt: T + 4 * DAY + 600_000, geofences: ["Home"] },
      { label: "Potsdam", visits: 2, lastAt: T + 11 * DAY + 600_000, geofences: [] },
      { label: "Paris", visits: 1, lastAt: T + 12 * DAY + 600_000, geofences: [] },
    ]);
    expect(stats.topCountries.map((c) => [c.label, c.visits])).toEqual([
      ["Germany", 7],
      ["France", 1],
    ]);
  });

  it("lists places by most recent arrival and by visits, guessing home for the dominant one", async () => {
    const stats = await placeStats(env.DB, CAR_ID);
    expect(stats.recent.map((p) => [p.label, p.visits])).toEqual([
      ["Louvre", 1],
      ["Hauptstraße", 2],
      ["Torstraße 1", 5],
    ]);
    expect(stats.topPlaces[0]).toMatchObject({ label: "Torstraße 1", visits: 5, geofence: "Home", category: "home" });
    // Nothing tells the others apart: no guess.
    expect(stats.topPlaces.slice(1).map((p) => p.category)).toEqual([null, null]);
  });

  it("keeps to one car when asked, and counts every car otherwise", async () => {
    expect((await placeStats(env.DB, CAR_ID)).topCountries.find((c) => c.label === "France")?.visits).toBe(1);
    expect((await placeStats(env.DB)).topCountries.find((c) => c.label === "France")?.visits).toBe(2);
  });

  it("caps the top places at the limit asked for", async () => {
    expect((await placeStats(env.DB, CAR_ID, { topLimit: 1 })).topPlaces).toHaveLength(1);
  });
});
