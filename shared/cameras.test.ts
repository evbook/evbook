import { describe, expect, it } from "bun:test";
import { cameraPasses, camerasBbox, type CameraPoint, type SpeedCamera } from "./cameras";
import camerasJson from "./cameras-cy.json";

const route: CameraPoint[] = [
  { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 40 },
  { at: 2500, latitude: 34.7, longitude: 33.001, speedKmh: 80 },
];

function camera(patch: Partial<SpeedCamera>): SpeedCamera {
  return {
    id: "t1",
    name: "Test camera",
    city: "Lemesos",
    lat: 34.7,
    lon: 33.0005,
    limitKmh: 50,
    fineFromKmh: 57,
    ...patch,
  };
}

describe("cameraPasses", () => {
  it("interpolates speed at the camera and flags exceedance", () => {
    const passes = cameraPasses(route, [camera({})]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.exceeded).toBe(true);
    expect(passes[0]?.speedKmh).toBeCloseTo(60, 0);
    expect(passes[0]?.at).toBeCloseTo(1250, 0);
    expect(passes[0]?.longitude).toBeCloseTo(33.0005, 6);
    expect(passes[0]?.limitKmh).toBe(50);
  });

  it("does not flag urban speeds inside the enforcement tolerance", () => {
    // Interpolated 53 km/h at a 50 limit: over the sign, inside the
    // police allowance (10% + 2 = 57), so no theoretical fine.
    const points: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 46 },
      { at: 2500, latitude: 34.7, longitude: 33.001, speedKmh: 60 },
    ];
    const passes = cameraPasses(points, [camera({})]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.speedKmh).toBeCloseTo(53, 0);
    expect(passes[0]?.exceeded).toBe(false);
  });

  it("flags urban speeds past the enforcement tolerance", () => {
    // Interpolated 58 km/h at a 50 limit is the first fined speed.
    const points: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 52 },
      { at: 2500, latitude: 34.7, longitude: 33.001, speedKmh: 64 },
    ];
    const passes = cameraPasses(points, [camera({})]);
    expect(passes[0]?.speedKmh).toBeCloseTo(58, 0);
    expect(passes[0]?.exceeded).toBe(true);
  });

  it("applies the 20% interurban tolerance at an 80 limit", () => {
    const at95: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 90 },
      { at: 2500, latitude: 34.7, longitude: 33.001, speedKmh: 100 },
    ];
    expect(cameraPasses(at95, [camera({ limitKmh: 80, fineFromKmh: 96 })])[0]?.exceeded).toBe(false);
    const at97: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 94 },
      { at: 2500, latitude: 34.7, longitude: 33.001, speedKmh: 100 },
    ];
    expect(cameraPasses(at97, [camera({ limitKmh: 80, fineFromKmh: 96 })])[0]?.exceeded).toBe(true);
  });

  it("uses the odometer-backed Hermite profile under steady braking", () => {
    // 80 -> 20 km/h over 2.5 s at constant deceleration travels 34.7 m;
    // half-way along the path the car is at ~58 km/h, not the
    // linear-in-distance 50.
    const points: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 80, odometerKm: 100 },
      { at: 2500, latitude: 34.7, longitude: 33.00038, speedKmh: 20, odometerKm: 100.034722 },
    ];
    const passes = cameraPasses(points, [camera({ lon: 33.00019 })]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.speedKmh).toBeCloseTo(58.3, 1);
    expect(passes[0]?.at).toBeCloseTo(904, 0);
  });

  it("falls back to linear-in-distance when the odometer is inconsistent", () => {
    const points: CameraPoint[] = [
      { at: 0, latitude: 34.7, longitude: 33.0, speedKmh: 80, odometerKm: 100 },
      { at: 2500, latitude: 34.7, longitude: 33.00038, speedKmh: 20, odometerKm: 101 },
    ];
    const passes = cameraPasses(points, [camera({ lon: 33.00019 })]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.speedKmh).toBeCloseTo(50, 0);
  });

  it("ignores a camera farther than 75 m from the route", () => {
    expect(cameraPasses(route, [camera({ lat: 34.7017 })])).toEqual([]);
  });

  it("still finds the near camera among far ones outside the route bbox", () => {
    const passes = cameraPasses(route, [camera({ id: "far", lat: 35.15, lon: 33.37 }), camera({ id: "near" })]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.cameraId).toBe("near");
  });

  it("never flags exceedance when the limit is unknown", () => {
    const passes = cameraPasses(route, [camera({ limitKmh: null, fineFromKmh: null })]);
    expect(passes).toHaveLength(1);
    expect(passes[0]?.exceeded).toBe(false);
    expect(passes[0]?.limitKmh).toBeNull();
  });

  it("collapses cameras at the same junction into one pass", () => {
    const passes = cameraPasses(route, [camera({ id: "a" }), camera({ id: "b", lon: 33.0008 })]);
    expect(passes).toHaveLength(1);
  });

  it("skips segments whose endpoint speed is unknown", () => {
    const points: CameraPoint[] = [route[0]!, { ...route[1]!, speedKmh: null }];
    expect(cameraPasses(points, [camera({})])).toEqual([]);
  });

  it("returns nothing for an empty route", () => {
    expect(cameraPasses([], [camera({})])).toEqual([]);
  });
});

describe("cameras-cy.json dataset", () => {
  const cameras = camerasJson as SpeedCamera[];

  it("has the expected shape and coverage", () => {
    expect(cameras.length).toBeGreaterThanOrEqual(50);
    expect(new Set(cameras.map((c) => c.id)).size).toBe(cameras.length);
    for (const c of cameras) {
      expect(c.lat).toBeGreaterThanOrEqual(34.4);
      expect(c.lat).toBeLessThanOrEqual(35.8);
      expect(c.lon).toBeGreaterThanOrEqual(32.1);
      expect(c.lon).toBeLessThanOrEqual(34.8);
      expect(c.limitKmh === null || (Number.isInteger(c.limitKmh) && c.limitKmh >= 30 && c.limitKmh <= 100)).toBe(true);
      const fineFromByLimit: Record<number, number> = { 40: 46, 50: 57, 65: 73.5, 80: 96 };
      expect(c.fineFromKmh).toBe(c.limitKmh === null ? null : fineFromByLimit[c.limitKmh]);
    }
  });

  it("computes the dataset bounding box", () => {
    expect(camerasBbox([])).toBeNull();
    expect(camerasBbox(cameras)).toEqual({
      minLat: Math.min(...cameras.map((c) => c.lat)),
      maxLat: Math.max(...cameras.map((c) => c.lat)),
      minLon: Math.min(...cameras.map((c) => c.lon)),
      maxLon: Math.max(...cameras.map((c) => c.lon)),
    });
  });
});
