import { describe, expect, it } from "bun:test";
import { boundingBox, findGeofence, haversineMeters } from "./geofence";

describe("geofence matching", () => {
  const home = { id: 1, latitude: 52.52, longitude: 13.405, radius: 100 };
  const work = { id: 2, latitude: 52.53, longitude: 13.42, radius: 50 };

  it("measures distance accurately", () => {
    // One degree of latitude is ~111 km.
    expect(haversineMeters(52, 13, 53, 13)).toBeCloseTo(111_195, -2);
    expect(haversineMeters(52.52, 13.405, 52.52, 13.405)).toBe(0);
  });

  it("matches a point inside the radius", () => {
    expect(findGeofence({ latitude: 52.5201, longitude: 13.4051 }, [home, work])?.id).toBe(1);
  });

  it("rejects a point outside every radius", () => {
    expect(findGeofence({ latitude: 52.6, longitude: 13.5 }, [home, work])).toBeNull();
  });

  it("prefers the nearest of two overlapping geofences", () => {
    const wide = { id: 3, latitude: 52.52, longitude: 13.405, radius: 4000 };
    const narrow = { id: 4, latitude: 52.5205, longitude: 13.4055, radius: 4000 };
    expect(findGeofence({ latitude: 52.5205, longitude: 13.4055 }, [wide, narrow])?.id).toBe(4);
  });

  it("returns null for a position with no coordinates", () => {
    expect(findGeofence({ latitude: null, longitude: null }, [home])).toBeNull();
  });

  it("builds a bounding box that contains the radius", () => {
    const box = boundingBox(52.52, 13.405, 100);
    expect(box.maxLat).toBeGreaterThan(52.52);
    expect(haversineMeters(52.52, 13.405, box.maxLat, 13.405)).toBeCloseTo(100, 0);
  });
});

describe("a place on the antimeridian", () => {
  it("matches a point on its other side", () => {
    const fiji = { id: 1, latitude: -16.5, longitude: 179.9998, radius: 100 };
    // 44.5 m east of the centre, across 180°.
    expect(findGeofence({ latitude: -16.5, longitude: -179.9998 }, [fiji])?.id).toBe(1);
  });
});

describe("haversineMeters (M1 edge cases)", () => {
  it("measures a degree of latitude within 50 m, and a point to itself as 0 (E13)", () => {
    expect(Math.abs(haversineMeters(52, 13, 53, 13) - 111_195)).toBeLessThan(50);
    expect(haversineMeters(52, 13, 52, 13)).toBe(0);
  });

  it("measures across the ±180° meridian the short way", () => {
    const d = haversineMeters(-16.5, 179.9998, -16.5, -179.9998);
    expect(d).toBeGreaterThan(40);
    expect(d).toBeLessThan(46);
  });
});

describe("findGeofence (M1 edge cases)", () => {
  const home = { id: 1, latitude: 52.52, longitude: 13.405, radius: 100 };
  const work = { id: 2, latitude: 52.53, longitude: 13.42, radius: 50 };

  it("finds home, and neither for a far point (E14)", () => {
    expect(findGeofence({ latitude: 52.5201, longitude: 13.4051 }, [home, work])?.id).toBe(1);
    expect(findGeofence({ latitude: 52.6, longitude: 13.5 }, [home, work])).toBeNull();
  });

  it("picks the nearer centre of two overlapping places, whatever their order (E15)", () => {
    const a = { id: 3, latitude: 52.52, longitude: 13.405, radius: 4000 };
    const b = { id: 4, latitude: 52.5205, longitude: 13.4055, radius: 4000 };
    expect(findGeofence({ latitude: 52.5205, longitude: 13.4055 }, [a, b])?.id).toBe(4);
    expect(findGeofence({ latitude: 52.5205, longitude: 13.4055 }, [b, a])?.id).toBe(4);
  });

  it("puts a point missing either coordinate in no place (E16)", () => {
    expect(findGeofence({ latitude: null, longitude: null }, [home])).toBeNull();
    expect(findGeofence({ latitude: 52.52, longitude: null }, [home])).toBeNull();
    expect(findGeofence({ latitude: null, longitude: 13.405 }, [home])).toBeNull();
  });

  it("matches a place straddling the meridian from its other side, about 43 m away (E18)", () => {
    const fiji = { id: 9, latitude: -16.5, longitude: 179.9998, radius: 100 };
    expect(findGeofence({ latitude: -16.5, longitude: -179.9998 }, [fiji])?.id).toBe(9);
  });

  it("leaves a point exactly on the radius outside (E19)", () => {
    const d = haversineMeters(52.52, 13.405, 52.521, 13.405);
    const edge = { id: 5, latitude: 52.52, longitude: 13.405, radius: d };
    expect(findGeofence({ latitude: 52.521, longitude: 13.405 }, [edge])).toBeNull();
    expect(findGeofence({ latitude: 52.521, longitude: 13.405 }, [{ ...edge, radius: d + 0.001 }])?.id).toBe(5);
  });

  it("breaks an exact tie by list order", () => {
    const a = { id: 6, latitude: 52.52, longitude: 13.405, radius: 100 };
    const b = { id: 7, latitude: 52.52, longitude: 13.405, radius: 200 };
    expect(findGeofence({ latitude: 52.52, longitude: 13.405 }, [a, b])?.id).toBe(6);
    expect(findGeofence({ latitude: 52.52, longitude: 13.405 }, [b, a])?.id).toBe(7);
  });
});

describe("boundingBox (M1 edge cases)", () => {
  it("puts its north and south edges the radius away (E17)", () => {
    const box = boundingBox(52.52, 13.405, 100);
    expect(box.maxLat).toBeGreaterThan(52.52);
    expect(Math.round(haversineMeters(52.52, 13.405, box.maxLat, 13.405))).toBe(100);
    expect(Math.round(haversineMeters(52.52, 13.405, box.minLat, 13.405))).toBe(100);
  });

  it("is wide enough to hold the radius east and west at the centre's latitude", () => {
    const box = boundingBox(52.52, 13.405, 1000);
    expect(haversineMeters(52.52, 13.405, 52.52, box.maxLon)).toBeGreaterThanOrEqual(1000);
    expect(haversineMeters(52.52, 13.405, 52.52, box.minLon)).toBeGreaterThanOrEqual(1000);
  });

  it("spans every meridian at a pole (E20)", () => {
    const box = boundingBox(90, 0, 100);
    expect(box.maxLon - 0).toBe(180);
    expect(0 - box.minLon).toBe(180);
    expect(boundingBox(-90, 10, 100).maxLon).toBe(190);
  });

  it("does not wrap edges past the meridian", () => {
    const box = boundingBox(-16.5, 179.9998, 100);
    expect(box.maxLon).toBeGreaterThan(180);
  });
});
