import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ADDRESS_RETRY_MS, repairMissingAddresses } from "./addressRepair";
import { geocodePacing } from "./repair";

const CAR_ID = 31;
const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const LAST_YEAR = NOW - 300 * 24 * HOUR;

// Every sweep paces its geocoding; only the spec about pacing needs to wait for it.
const THROTTLE_MS = geocodePacing.throttleMs;
beforeAll(() => {
  geocodePacing.throttleMs = 0;
});
afterAll(() => {
  geocodePacing.throttleMs = THROTTLE_MS;
});

async function reset() {
  for (const table of [
    "charges",
    "charging_processes",
    "positions",
    "drives",
    "states",
    "updates",
    "addresses",
    "cars",
  ]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare(
    "INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, 10, 20, 'VIN31', 'Bro', ?, ?)",
  )
    .bind(CAR_ID, NOW, NOW)
    .run();
  await env.DB.prepare("INSERT OR REPLACE INTO car_settings (car_id) VALUES (?)").bind(CAR_ID).run();
}

describe("address repair", () => {
  beforeEach(reset);
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /**
   * A geocoder that knows every point except the ones at latitude 0 — the open
   * sea, a point no geocoder has an answer for.
   */
  function geocoderWithoutTheSea(): string[] {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      const url = new URL(String(input));
      const lat = url.searchParams.get("lat") ?? "";
      asked.push(lat);
      if (Number(lat) === 0) return Promise.resolve(new Response("{}", { status: 404 }));
      return Promise.resolve(
        Response.json({
          osm_id: 1000 + Math.round(Number(lat) * 100),
          osm_type: "way",
          lat,
          lon: url.searchParams.get("lon"),
          name: "Torstraße 1",
          display_name: "Torstraße 1, Berlin",
          address: { road: "Torstraße", house_number: "1", city: "Berlin", country: "Germany" },
        }),
      );
    });
    return asked;
  }

  /** A finished drive from and to one point, `hoursAgo` before NOW. */
  async function finishedDrive(hoursAgo: number, latitude: number): Promise<number> {
    const at = NOW - hoursAgo * HOUR;
    const position = await env.DB.prepare(
      "INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, ?, 13.4) RETURNING id",
    )
      .bind(CAR_ID, at, latitude)
      .first<{ id: number }>();
    const row = await env.DB.prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, start_position_id, end_position_id) " +
        "VALUES (?, ?, ?, ?, ?) RETURNING id",
    )
      .bind(CAR_ID, at, at + 600_000, position!.id, position!.id)
      .first<{ id: number }>();
    return row!.id;
  }

  /** A finished charging session at one point, `hoursAgo` before NOW. */
  async function finishedCharge(hoursAgo: number, latitude: number): Promise<number> {
    const at = NOW - hoursAgo * HOUR;
    const position = await env.DB.prepare(
      "INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, ?, 13.4) RETURNING id",
    )
      .bind(CAR_ID, at, latitude)
      .first<{ id: number }>();
    const row = await env.DB.prepare(
      "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, position_id) VALUES (?, ?, ?, ?) RETURNING id",
    )
      .bind(CAR_ID, at, at + HOUR, position!.id)
      .first<{ id: number }>();
    return row!.id;
  }

  const driveAddress = (id: number) =>
    env.DB.prepare("SELECT start_address_id, end_address_id FROM drives WHERE id = ?")
      .bind(id)
      .first<{ start_address_id: number | null; end_address_id: number | null }>();

  it("reaches older drives past the newest ones the geocoder cannot answer for", async () => {
    geocoderWithoutTheSea();
    // Eight drives at sea fill a run's budget; the older one on land used to
    // wait behind them forever.
    for (let i = 0; i < 8; i++) await finishedDrive(1 + i, 0);
    const onLand = await finishedDrive(100, 52.5);

    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);
    expect((await driveAddress(onLand))?.start_address_id).toBeNull();

    const second = await repairMissingAddresses(env.DB, "http://geocoder.test", NOW + 10 * 60_000);
    expect(second.repaired).toBe(1);
    const repaired = await driveAddress(onLand);
    expect(repaired?.start_address_id).not.toBeNull();
    expect(repaired?.end_address_id).toBe(repaired?.start_address_id);
  });

  it("asks again about a drive it could not answer for, once the wait is over", async () => {
    const asked = geocoderWithoutTheSea();
    await finishedDrive(1, 0);

    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);
    const first = asked.length;
    expect(first).toBeGreaterThan(0);

    // Inside the wait: not asked about at all.
    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW + ADDRESS_RETRY_MS - 60_000);
    expect(asked.length).toBe(first);

    // After it: asked again.
    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW + ADDRESS_RETRY_MS + 60_000);
    expect(asked.length).toBeGreaterThan(first);
  });

  it("reaches older charging sessions past the newest ones it cannot answer for", async () => {
    geocoderWithoutTheSea();
    for (let i = 0; i < 8; i++) await finishedCharge(1 + i, 0);
    const onLand = await finishedCharge(100, 52.5);

    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);
    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW + 10 * 60_000);

    const row = await env.DB.prepare("SELECT address_id FROM charging_processes WHERE id = ?")
      .bind(onLand)
      .first<{ address_id: number | null }>();
    expect(row?.address_id).not.toBeNull();
  });

  it("finds its rows through the missing-address indexes", async () => {
    const plan = async (sql: string) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(0, 8).all<{ detail: string }>()).results
        .map((r) => r.detail)
        .join("\n");
    const drives = await plan(
      "SELECT d.id FROM drives d WHERE d.end_date_at IS NOT NULL " +
        "AND (d.start_address_id IS NULL OR d.end_address_id IS NULL) " +
        "AND (d.address_tried_at IS NULL OR d.address_tried_at < ?1) " +
        "ORDER BY d.address_tried_at, d.start_date_at DESC LIMIT ?2",
    );
    expect(drives).toContain("drives_missing_address");
    expect(drives).not.toContain("TEMP B-TREE");
    const sessions = await plan(
      "SELECT cp.id FROM charging_processes cp WHERE cp.address_id IS NULL " +
        "AND (cp.address_tried_at IS NULL OR cp.address_tried_at < ?1) " +
        "ORDER BY cp.address_tried_at, cp.start_date_at DESC LIMIT ?2",
    );
    expect(sessions).toContain("charging_processes_missing_address");
    expect(sessions).not.toContain("TEMP B-TREE");
  });

  it("keeps to Nominatim's one request a second", () => {
    expect(THROTTLE_MS).toBeGreaterThanOrEqual(1_000);
  });

  it("spaces every geocoding request, the address and the POI lookup alike", async () => {
    geocodePacing.throttleMs = 300;
    const at: number[] = [];
    vi.stubGlobal("fetch", () => {
      at.push(Date.now());
      // A bare town: no road, no name, so the POI layer is asked too.
      return Promise.resolve({
        ok: true,
        json: () =>
          Promise.resolve({
            osm_id: 77,
            osm_type: "relation",
            lat: "52.5",
            lon: "13.4",
            name: "",
            display_name: "Somewhere",
            address: { city: "Somewhere", country: "Germany" },
          }),
      } as Response);
    });
    const start = await env.DB.prepare(
      "INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, 52.5, 13.4) RETURNING id",
    )
      .bind(CAR_ID, LAST_YEAR)
      .first<{ id: number }>();
    await env.DB.prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, start_position_id, end_position_id) VALUES (?, ?, ?, ?, ?)",
    )
      .bind(CAR_ID, LAST_YEAR, LAST_YEAR + HOUR, start!.id, start!.id)
      .run();

    try {
      await repairMissingAddresses(env.DB, "http://geocoder.test");
    } finally {
      geocodePacing.throttleMs = 0;
    }

    expect(at.length).toBeGreaterThanOrEqual(2);
    for (let i = 1; i < at.length; i++) expect(at[i]! - at[i - 1]!).toBeGreaterThanOrEqual(250);
  });
});
