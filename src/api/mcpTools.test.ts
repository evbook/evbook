import { describe, expect, it } from "bun:test";
import { TOOLS, scrub } from "./mcpTools";

describe("scrub", () => {
  it("drops coordinates, tracks, samples and the VIN at any depth", () => {
    const out = scrub({
      vin: "5YJ3E1EA0KF000001",
      drive: {
        startLabel: "Home",
        latitude: 52.5,
        longitude: 13.4,
        startLatitude: 52.5,
        startLongitude: 13.4,
        endLatitude: 52.6,
        endLongitude: 13.5,
        positions: [{ latitude: 1, longitude: 2 }],
        stops: [{ name: "Café", lat: 1, lng: 2 }],
      },
      samples: [{ batteryLevel: 50 }],
      dcCurve: [{ band: 10, samples: 4 }],
    });
    expect(out).toEqual({
      drive: { startLabel: "Home", stops: [{ name: "Café" }] },
      dcCurve: [{ band: 10, samples: 4 }],
    });
  });

  it("writes timestamps as ISO 8601", () => {
    const at = 1_764_547_200_000;
    expect(
      scrub({
        startAt: at,
        since: at,
        from: at,
        startSpan: { after: at, before: at + 60_000 },
        endAt: null,
        durationMin: 12,
        odometerKm: 120_000,
      }),
    ).toEqual({
      startAt: "2025-12-01T00:00:00.000Z",
      since: "2025-12-01T00:00:00.000Z",
      from: "2025-12-01T00:00:00.000Z",
      startSpan: { after: "2025-12-01T00:00:00.000Z", before: "2025-12-01T00:01:00.000Z" },
      endAt: null,
      durationMin: 12,
      odometerKm: 120_000,
    });
  });
});

describe("tools", () => {
  const byName = (name: string) => TOOLS.find((t) => t.name === name)!;

  it("have unique names", () => {
    expect(new Set(TOOLS.map((t) => t.name)).size).toBe(TOOLS.length);
  });

  it("turn ISO dates into the API's epoch milliseconds", () => {
    const drives = byName("list_drives");
    const { path, query } = drives.request(
      drives.input.parse({ carId: 2, from: "2026-11-01", to: "2026-12-01T00:00:00Z" }),
    );
    expect(path).toBe("/drives");
    expect(query).toMatchObject({
      carId: 2,
      from: Date.UTC(2026, 10, 1),
      to: Date.UTC(2026, 11, 1),
      limit: 20,
      offset: 0,
    });
  });

  it("refuse what is not a date, and pages past 50 rows", () => {
    const drives = byName("list_drives");
    expect(drives.input.safeParse({ from: "last week" }).success).toBe(false);
    expect(drives.input.safeParse({ limit: 51 }).success).toBe(false);
  });

  it("does not advertise date-window filters on lifetime place stats", () => {
    const places = byName("get_place_stats");
    const { path, query } = places.request(places.input.parse({ carId: 2, limit: 10 }));
    expect(path).toBe("/stats/places");
    expect(query).toEqual({ carId: 2, limit: 10 });
    expect("from" in places.input.shape).toBe(false);
    expect("to" in places.input.shape).toBe(false);
  });

  it("read only GET routes under /api/v1, never one that exports or downloads", () => {
    for (const tool of TOOLS) {
      const { path } = tool.request(tool.input.parse({ carId: 1, driveId: 1, chargeId: 1 }));
      expect(path, tool.name).toMatch(/^\/[a-z]/);
      expect(path, tool.name).not.toMatch(/export|gpx|csv|documents|density|route/);
    }
  });
});
