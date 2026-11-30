import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedComparableDrive } from "../../../test/seed";
import { drivesRoute, listDrives, type DriveFilters } from "./drives";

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
