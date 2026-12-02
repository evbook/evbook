import { env } from "cloudflare:test";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ADDRESS_RETRY_MS,
  DRIVES_TO_REPAIR_SQL,
  SESSIONS_TO_REPAIR_SQL,
  repairMissingAddresses,
} from "./addressRepair";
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

  /** A position at `latitude` (or none at all for null), returning its id. */
  async function position(latitude: number | null, at = NOW - HOUR): Promise<number> {
    const row = await env.DB.prepare(
      "INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, ?, 13.4) RETURNING id",
    )
      .bind(CAR_ID, at, latitude)
      .first<{ id: number }>();
    return row!.id;
  }

  /** An address row of its own, standing for one another writer already set. */
  async function knownAddress(osmId: number): Promise<number> {
    const row = await env.DB.prepare(
      "INSERT INTO addresses (osm_id, osm_type, raw, inserted_at, updated_at) VALUES (?, 'node', '{}', ?, ?) RETURNING id",
    )
      .bind(osmId, NOW, NOW)
      .first<{ id: number }>();
    return row!.id;
  }

  async function drive(attrs: {
    start: number | null;
    end: number | null;
    startAddress?: number | null;
    endAddress?: number | null;
    finished?: boolean;
  }): Promise<number> {
    const at = NOW - 2 * HOUR;
    const row = await env.DB.prepare(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, start_position_id, end_position_id, " +
        "start_address_id, end_address_id) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id",
    )
      .bind(
        CAR_ID,
        at,
        attrs.finished === false ? null : at + 600_000,
        attrs.start,
        attrs.end,
        attrs.startAddress ?? null,
        attrs.endAddress ?? null,
      )
      .first<{ id: number }>();
    return row!.id;
  }

  const triedAt = (table: "drives" | "charging_processes", id: number) =>
    env.DB.prepare(`SELECT address_tried_at FROM ${table} WHERE id = ?`)
      .bind(id)
      .first<{ address_tried_at: number | null }>()
      .then((r) => r?.address_tried_at ?? null);

  /** The latitudes asked about by address lookups, the POI layer's requests left out. */
  const addressQuestions = (asked: string[], urls: string[]) => asked.filter((_, i) => !urls[i]!.includes("layer=poi"));

  function recordingGeocoder(): { lats: string[]; urls: string[] } {
    const lats = geocoderWithoutTheSea();
    const urls: string[] = [];
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
      urls.push(String(input));
      return inner(input);
    });
    return { lats, urls };
  }

  it("uses the missing-address indexes for its own two selections, with no sort step (E4)", async () => {
    const plan = async (sql: string) =>
      (await env.DB.prepare(`EXPLAIN QUERY PLAN ${sql}`).bind(0, 8).all<{ detail: string }>()).results
        .map((r) => r.detail)
        .join("\n");
    const drives = await plan(DRIVES_TO_REPAIR_SQL);
    expect(drives).toContain("drives_missing_address");
    expect(drives).not.toContain("TEMP B-TREE");
    const sessions = await plan(SESSIONS_TO_REPAIR_SQL);
    expect(sessions).toContain("charging_processes_missing_address");
    expect(sessions).not.toContain("TEMP B-TREE");
  });

  it("asks only about the end that has no address (E7)", async () => {
    const { lats, urls } = recordingGeocoder();
    const home = await knownAddress(1);
    const id = await drive({ start: await position(40), end: await position(52.5), startAddress: home });

    const result = await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);

    expect(addressQuestions(lats, urls)).toEqual(["52.5"]);
    expect(result.repaired).toBe(1);
    const row = await driveAddress(id);
    expect(row?.start_address_id).toBe(home);
    expect(row?.end_address_id).not.toBeNull();
  });

  it("does not pick a drive whose only missing end has nothing to ask about (E8)", async () => {
    const { lats } = recordingGeocoder();
    const home = await knownAddress(1);
    const noPosition = await drive({ start: await position(52.5), end: null, startAddress: home });
    const noLatitude = await drive({ start: await position(52.5), end: await position(null), startAddress: home });

    expect(await repairMissingAddresses(env.DB, "http://geocoder.test", NOW)).toEqual({ repaired: 0 });
    expect(lats).toEqual([]);
    expect(await triedAt("drives", noPosition)).toBeNull();
    expect(await triedAt("drives", noLatitude)).toBeNull();
  });

  it("asks about the other end alone when one missing end has nothing to ask about, and stamps it (E8)", async () => {
    const { lats, urls } = recordingGeocoder();
    const id = await drive({ start: await position(52.5), end: await position(null) });

    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);

    expect(addressQuestions(lats, urls)).toEqual(["52.5"]);
    const row = await driveAddress(id);
    expect(row?.start_address_id).not.toBeNull();
    expect(row?.end_address_id).toBeNull();
    expect(await triedAt("drives", id)).toBe(NOW);
  });

  it("never picks an unfinished drive, but does pick an unfinished charging session (E9)", async () => {
    const { lats } = recordingGeocoder();
    const open = await drive({ start: await position(52.5), end: await position(52.6), finished: false });

    expect(await repairMissingAddresses(env.DB, "http://geocoder.test", NOW)).toEqual({ repaired: 0 });
    expect(lats).toEqual([]);
    expect(await triedAt("drives", open)).toBeNull();

    const session = await env.DB.prepare(
      "INSERT INTO charging_processes (car_id, start_date_at, position_id) VALUES (?, ?, ?) RETURNING id",
    )
      .bind(CAR_ID, NOW - HOUR, await position(52.7))
      .first<{ id: number }>();
    expect(await repairMissingAddresses(env.DB, "http://geocoder.test", NOW)).toEqual({ repaired: 1 });
    const row = await env.DB.prepare("SELECT address_id, address_tried_at FROM charging_processes WHERE id = ?")
      .bind(session!.id)
      .first<{ address_id: number | null; address_tried_at: number | null }>();
    expect(row?.address_id).not.toBeNull();
    expect(row?.address_tried_at).toBe(NOW);
  });

  it("leaves an address another writer set while it was asking (E10)", async () => {
    geocoderWithoutTheSea();
    const answered = globalThis.fetch;
    const closedWith = await knownAddress(2);
    const id = await drive({ start: await position(52.5), end: await position(52.6) });
    let closed = false;
    vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
      // The drive is closed again mid-request, and that close finds the end's address.
      if (!closed) {
        closed = true;
        await env.DB.prepare("UPDATE drives SET end_address_id = ? WHERE id = ?").bind(closedWith, id).run();
      }
      return answered(input);
    });

    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);

    const row = await driveAddress(id);
    expect(row?.end_address_id).toBe(closedWith);
    expect(row?.start_address_id).not.toBeNull();
    expect(row?.start_address_id).not.toBe(closedWith);
  });

  it("stamps a row it found an address for too, so a cleared address is not asked again at once (R4)", async () => {
    geocoderWithoutTheSea();
    const id = await drive({ start: await position(52.5), end: await position(52.6) });
    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);
    expect(await triedAt("drives", id)).toBe(NOW);
  });

  it("counts a drive once however many ends it repaired, and every session (R7)", async () => {
    geocoderWithoutTheSea();
    await drive({ start: await position(52.5), end: await position(52.6) });
    await drive({ start: await position(0), end: await position(0) });
    await env.DB.prepare(
      "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, position_id) VALUES (?, ?, ?, ?)",
    )
      .bind(CAR_ID, NOW - HOUR, NOW, await position(52.8))
      .run();
    expect(await repairMissingAddresses(env.DB, "http://geocoder.test", NOW)).toEqual({ repaired: 2 });
  });

  it("asks about one point once per run (free choice)", async () => {
    const { lats, urls } = recordingGeocoder();
    const here = await position(52.5);
    await drive({ start: here, end: here });
    await env.DB.prepare("INSERT INTO charging_processes (car_id, start_date_at, position_id) VALUES (?, ?, ?)")
      .bind(CAR_ID, NOW - HOUR, await position(52.5))
      .run();
    await repairMissingAddresses(env.DB, "http://geocoder.test", NOW);
    expect(addressQuestions(lats, urls)).toEqual(["52.5"]);
  });

  it("makes no request and returns 0 when there is nothing to repair (E11)", async () => {
    const { lats } = recordingGeocoder();
    const home = await knownAddress(1);
    await drive({ start: await position(52.5), end: await position(52.6), startAddress: home, endAddress: home });
    expect(await repairMissingAddresses(env.DB, "http://geocoder.test", NOW)).toEqual({ repaired: 0 });
    expect(lats).toEqual([]);
  });
});
