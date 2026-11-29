import { describe, expect, it } from "bun:test";
import { kmToMiles, milesToKm, mphToKmh } from "./convert";

describe("unit conversion", () => {
  it("matches TeslaMate's factors", () => {
    expect(mphToKmh(62)).toBe(100);
    expect(milesToKm(100, 2)).toBeCloseTo(160.93, 2);
    expect(kmToMiles(160.93, 2)).toBeCloseTo(100, 1);
  });

  it("passes null through", () => {
    expect(mphToKmh(null)).toBeNull();
    expect(milesToKm(undefined, 2)).toBeNull();
  });
});
