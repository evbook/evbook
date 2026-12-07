import { describe, expect, it } from "bun:test";
import { MIN_RANGE_SOC_POINTS, rangeAtFullKm } from "./range";

describe("real-world range", () => {
  it("scales the distance driven to a full battery", () => {
    expect(rangeAtFullKm(300, 75)).toBeCloseTo(400, 9);
  });

  it("is unknown below the floor, where the whole-percent rounding is the figure", () => {
    expect(rangeAtFullKm(10, 1)).toBeNull();
    expect(rangeAtFullKm(40, MIN_RANGE_SOC_POINTS - 0.5)).toBeNull();
    expect(rangeAtFullKm(40, MIN_RANGE_SOC_POINTS)).toBeCloseTo(800, 9);
  });

  it("is unknown without a distance or a charge used", () => {
    expect(rangeAtFullKm(null, 20)).toBeNull();
    expect(rangeAtFullKm(100, null)).toBeNull();
  });
});
