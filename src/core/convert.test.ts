import { describe, expect, it } from "bun:test";
import { kmToMiles, milesToKm, mphToKmh } from "./convert";

describe("mphToKmh", () => {
  it("rounds to a whole km/h (E1)", () => {
    expect(mphToKmh(50)).toBe(80);
    expect(mphToKmh(75)).toBe(121);
  });

  it("passes a missing speed through as missing (E3)", () => {
    expect(mphToKmh(null)).toBeNull();
    expect(mphToKmh(undefined)).toBeNull();
  });

  it("converts zero to zero, not missing", () => {
    expect(mphToKmh(0)).toBe(0);
  });
});

describe("milesToKm and kmToMiles", () => {
  it("rounds to the decimals asked for (E2)", () => {
    expect(milesToKm(250, 1)).toBe(402.3);
    expect(kmToMiles(402.34, 2)).toBe(250);
  });

  it("gives a whole number at zero decimals", () => {
    expect(milesToKm(250, 0)).toBe(402);
    expect(kmToMiles(100, 0)).toBe(62);
  });

  it("passes a missing distance through as missing (E3)", () => {
    expect(milesToKm(null, 2)).toBeNull();
    expect(milesToKm(undefined, 2)).toBeNull();
    expect(kmToMiles(null, 2)).toBeNull();
    expect(kmToMiles(undefined, 2)).toBeNull();
  });

  it("round-trips km through miles at 12 decimals and back at 6 (E4)", () => {
    for (const km of [8412, 248]) {
      expect(milesToKm(kmToMiles(km, 12), 6)).toBe(km);
    }
  });

  it("treats zero as a value (E5)", () => {
    expect(milesToKm(0, 2)).toBe(0);
    expect(kmToMiles(0, 2)).toBe(0);
  });

  it("never returns negative zero", () => {
    expect(Object.is(milesToKm(-0.0001, 2), 0)).toBe(true);
  });
});
