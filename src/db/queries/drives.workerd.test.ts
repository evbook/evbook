import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedComparableDrive, seedGeofence } from "../../../test/seed";
import { drivesRoute, listDrives, sameRoute, sameRouteDrives, type DriveFilters } from "./drives";

const CAR_ID = 61;
const T = 1_780_000_000_000;
const DAY = 86_400_000;

function filters(overrides: Partial<DriveFilters> = {}): DriveFilters {
  return {
    carId: CAR_ID,
    sort: "date",
    dir: "desc",
    limit: 50,
    offset: 0,
    preferredRange: "rated",
    ...overrides,
  };
}

const drive = (distance: number, at: number) =>
  seedComparableDrive(CAR_ID, { at, distance, durationMin: 10, speedMax: 80, rangeUsed: 5 });

describe("listDrives", () => {
  beforeEach(() => resetLoggedCar(CAR_ID, { efficiency: 0.15 }));

  it("takes a half-open date window: a drive starting at the end belongs to the next one", async () => {
    await drive(10, T);
    const inside = await drive(20, T + DAY);
    await drive(30, T + 2 * DAY);

    const list = await listDrives(env.DB, filters({ from: T + DAY, to: T + 2 * DAY }));
    expect(list.drives.map((d) => d.id)).toEqual([inside]);
    expect(list.totals).toMatchObject({ count: 1, distanceKm: 20 });
    // The slider bounds stay on everything logged, not on the window.
    expect(list.bounds.distanceKm).toEqual({ min: 10, max: 30 });
  });

  it("searches for a % literally, not as a wildcard", async () => {
    const at = async (id: number, displayName: string) =>
      env.DB.prepare("INSERT INTO addresses (id, display_name, inserted_at, updated_at) VALUES (?, ?, 0, 0)")
        .bind(id, displayName)
        .run();
    await at(1, "Garage 50% off, Berlin");
    await at(2, "Garage 500, Berlin");
    const sale = await drive(10, T);
    const other = await drive(10, T + DAY);
    await env.DB.prepare("UPDATE drives SET end_address_id = 1 WHERE id = ?").bind(sale).run();
    await env.DB.prepare("UPDATE drives SET end_address_id = 2 WHERE id = ?").bind(other).run();

    expect((await listDrives(env.DB, filters({ search: "50%" }))).drives.map((d) => d.id)).toEqual([sale]);
    // The whole address is searched, not only the label shown, and case does not matter.
    expect((await listDrives(env.DB, filters({ search: "berlin" }))).drives.map((d) => d.id)).toEqual([other, sale]);
  });

  it("sorts by the chosen column in either direction, with unknown values last both ways", async () => {
    const short = await drive(10, T);
    const long = await drive(30, T + DAY);
    const unknown = await drive(20, T + 2 * DAY);
    await env.DB.prepare("UPDATE drives SET distance = NULL WHERE id = ?").bind(unknown).run();

    const ids = async (dir: "asc" | "desc") =>
      (await listDrives(env.DB, filters({ sort: "distance", dir }))).drives.map((d) => d.id);
    expect(await ids("asc")).toEqual([short, long, unknown]);
    expect(await ids("desc")).toEqual([long, short, unknown]);

    // Paging walks the same order.
    const page = await listDrives(env.DB, filters({ sort: "distance", dir: "desc", limit: 1, offset: 1 }));
    expect(page.drives.map((d) => d.id)).toEqual([short]);
    expect(page.totals.count).toBe(3);
  });
});

describe("drivesRoute", () => {
  beforeEach(() => resetLoggedCar(CAR_ID));

  /**
   * A drive whose positions have ids `firstId` onwards, `count` of them, one a
   * second apart, latitudes counting up from `lat`. Ids are chosen so that
   * neither end is a multiple of the stride the route thins by.
   */
  async function longDrive(firstId: number, count: number, at: number, lat: number): Promise<void> {
    const lastId = firstId + count - 1;
    const row = await env.DB.prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, distance, start_position_id, end_position_id) " +
        "VALUES (?, ?, ?, 50, ?, ?) RETURNING id",
    )
      .bind(CAR_ID, at, at + count * 1000, firstId, lastId)
      .first<{ id: number }>();
    await env.DB.prepare(
      `INSERT INTO positions (id, car_id, drive_id, date_at, latitude, longitude)
       WITH RECURSIVE seq(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM seq WHERE i < ? - 1)
       SELECT ? + i, ?, ?, ? + i * 1000, ? + i * 0.0001, 13.4 FROM seq`,
    )
      .bind(count, firstId, CAR_ID, row!.id, at, lat)
      .run();
  }

  it("keeps each drive's first and last position when the track is thinned", async () => {
    // 3002 positions: thinned to every third id.
    await longDrive(10_001, 2001, T, 50);
    await longDrive(20_002, 1001, T + DAY, 60);
    for (const id of [10_001, 12_001, 20_002, 21_002]) expect(id % 3).not.toBe(0);

    const route = await drivesRoute(env.DB, filters());
    expect(route.path.length).toBeLessThan(1500);
    expect(route.fromAt).toBe(T);

    const lats = route.path.map((p) => p.latitude);
    const firstOfSecond = lats.findIndex((lat) => lat >= 60);
    expect(lats[0]).toBe(50);
    expect(lats[firstOfSecond - 1]).toBeCloseTo(50 + 2000 * 0.0001, 9);
    expect(lats[firstOfSecond]).toBe(60);
    expect(lats[lats.length - 1]).toBeCloseTo(60 + 1000 * 0.0001, 9);
  });
});

describe("sameRoute", () => {
  beforeEach(() => resetLoggedCar(CAR_ID, { efficiency: 0.15 }));

  const HOME: [number, number] = [52.5, 13.4];
  const OFFICE: [number, number] = [52.6, 13.5];
  // About 110 m north of each: still the same place.
  const nearHome: [number, number] = [52.501, 13.4];
  const nearOffice: [number, number] = [52.601, 13.5];
  // About 1.1 km away: somewhere else.
  const elsewhere: [number, number] = [52.61, 13.5];

  /** A drive between two points, its ends being its first and last positions. */
  async function routeDrive(opts: {
    at: number;
    from: [number, number] | null;
    to: [number, number] | null;
    distance?: number;
    durationMin?: number;
    rangeUsed?: number;
    reconstructed?: boolean;
    startGeofenceId?: number;
    endGeofenceId?: number;
  }): Promise<number> {
    const durationMin = opts.durationMin ?? 20;
    const distance = opts.distance ?? 15;
    const drive = await env.DB.prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, distance, duration_min, start_km, end_km, " +
        "start_rated_range_km, end_rated_range_km, reconstructed, start_geofence_id, end_geofence_id) " +
        "VALUES (?, ?, ?, ?, ?, 0, ?, 300, ?, ?, ?, ?) RETURNING id",
    )
      .bind(
        CAR_ID,
        opts.at,
        opts.at + durationMin * 60_000,
        distance,
        durationMin,
        distance,
        300 - (opts.rangeUsed ?? 10),
        opts.reconstructed ? 1 : 0,
        opts.startGeofenceId ?? null,
        opts.endGeofenceId ?? null,
      )
      .first<{ id: number }>();
    const position = async (point: [number, number] | null, at: number) => {
      if (!point) return null;
      const row = await env.DB.prepare(
        "INSERT INTO positions (car_id, drive_id, date_at, latitude, longitude) VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
        .bind(CAR_ID, drive!.id, at, point[0], point[1])
        .first<{ id: number }>();
      return row!.id;
    };
    const start = await position(opts.from, opts.at);
    const end = await position(opts.to, opts.at + durationMin * 60_000);
    await env.DB.prepare("UPDATE drives SET start_position_id = ?, end_position_id = ? WHERE id = ?")
      .bind(start, end, drive!.id)
      .run();
    return drive!.id;
  }

  it("compares with the car's other drives between the same two places, in that direction only", async () => {
    const current = await routeDrive({ at: T + 5 * DAY, from: HOME, to: OFFICE, durationMin: 30, rangeUsed: 20 });
    const a = await routeDrive({ at: T, from: nearHome, to: nearOffice, durationMin: 20, rangeUsed: 10 });
    const b = await routeDrive({ at: T + DAY, from: HOME, to: OFFICE, durationMin: 40, rangeUsed: 14 });
    // None of these is the same route.
    await routeDrive({ at: T + 2 * DAY, from: OFFICE, to: HOME });
    await routeDrive({ at: T + 3 * DAY, from: HOME, to: elsewhere });
    await routeDrive({ at: T + 4 * DAY, from: HOME, to: OFFICE, reconstructed: true });

    const result = await sameRoute(env.DB, current, "rated");
    expect(result?.match).toEqual({
      start: { kind: "nearby", radiusM: 250 },
      end: { kind: "nearby", radiusM: 250 },
    });
    if (!result?.match) throw new Error("expected a match");
    expect(result.count).toBe(2);
    expect(result.firstAt).toBe(T);
    expect(result.lastAt).toBe(T + DAY);

    const { durationMin, consumptionKwhPer100km, energyUsedKwh, avgSpeedKmh } = result.figures;
    expect(durationMin).toEqual({ value: 30, average: 30, min: 20, max: 40, count: 2, below: 1, above: 1 });
    // 3 kWh over 15 km here; the others used 1.5 and 2.1 kWh over 30 km between them.
    expect(energyUsedKwh.value).toBeCloseTo(3);
    expect(consumptionKwhPer100km.value).toBeCloseTo(20);
    expect(consumptionKwhPer100km.average).toBeCloseTo(12);
    expect(consumptionKwhPer100km.below).toBe(2);
    // 30 km in 60 minutes.
    expect(avgSpeedKmh.average).toBeCloseTo(30);

    // The others one by one, oldest first, with the figures the summary was made of.
    expect(result.at).toBe(T + 5 * DAY);
    expect(result.peers.map((p) => [p.id, p.at, p.figures.durationMin])).toEqual([
      [a, T, 20],
      [b, T + DAY, 40],
    ]);
    expect(result.peers[0]?.figures.energyUsedKwh).toBeCloseTo(1.5);

    const list = await sameRouteDrives(env.DB, current, "rated", 2);
    // This drive is in the table too, newest first, and the cap is reported against the whole.
    expect(list?.drives.map((d) => d.id)).toEqual([current, b]);
    expect(list).toMatchObject({ total: 3, limit: 2 });
    expect((await sameRouteDrives(env.DB, current, "rated", 50))?.drives.map((d) => d.id)).toEqual([current, b, a]);
  });

  it("takes a geo-fence end as the whole geo-fence, wherever in it the car stopped", async () => {
    const office = await seedGeofence({ name: "Office", latitude: OFFICE[0], longitude: OFFICE[1], radius: 2000 });
    const current = await routeDrive({ at: T + DAY, from: HOME, to: OFFICE, endGeofenceId: office });
    const far = await routeDrive({ at: T, from: HOME, to: elsewhere, endGeofenceId: office });
    await routeDrive({ at: T, from: HOME, to: OFFICE });

    const result = await sameRoute(env.DB, current, "rated");
    expect(result?.match).toEqual({
      start: { kind: "nearby", radiusM: 250 },
      end: { kind: "geofence", geofenceId: office },
    });
    expect((await sameRouteDrives(env.DB, current, "rated", 50))?.drives.map((d) => d.id)).toEqual([current, far]);
  });

  it("has nothing to match by when an end has neither a geo-fence nor a position", async () => {
    const current = await routeDrive({ at: T, from: HOME, to: null });
    await routeDrive({ at: T + DAY, from: HOME, to: OFFICE });
    expect(await sameRoute(env.DB, current, "rated")).toEqual({ match: null });
    expect(await sameRouteDrives(env.DB, current, "rated", 50)).toEqual({ drives: [], total: 0, limit: 50 });
    expect(await sameRoute(env.DB, 999_999, "rated")).toBeNull();
  });

  it("reports no figures to beat when this drive has none", async () => {
    const current = await routeDrive({ at: T + DAY, from: HOME, to: OFFICE });
    await routeDrive({ at: T, from: HOME, to: OFFICE, durationMin: 25 });
    await env.DB.prepare("UPDATE drives SET outside_temp_avg = NULL WHERE id = ?").bind(current).run();
    const result = await sameRoute(env.DB, current, "rated");
    if (!result?.match) throw new Error("expected a match");
    expect(result.figures.outsideTempAvg).toEqual({
      value: null,
      average: null,
      min: null,
      max: null,
      count: 0,
      below: null,
      above: null,
    });
  });
});
