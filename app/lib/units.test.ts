import { describe, expect, it } from "bun:test";
import { durationRangeText } from "./format";
import {
  consumption,
  consumptionValue,
  DEFAULT_UNITS,
  duration,
  hours,
  since,
  temperatureDifference,
  type Units,
} from "./units";

/**
 * The consumption pair, which is the one conversion in here with a history: four
 * pages once printed the per-100-km figure under a miles label, and the fix was to
 * make this the only place that knows. So this pins the factor rather than trusting
 * it, in both units and in both directions the drives page needs it.
 */

const KM: Units = DEFAULT_UNITS;
const MI: Units = { ...DEFAULT_UNITS, unitOfLength: "mi" };

describe("consumption", () => {
  it("reads per kilometre, ten times the per-100-km figure", () => {
    expect(consumption(17.3, KM)).toBe("173 Wh/km");
  });

  it("goes up for miles, a mile being the longer distance to cover", () => {
    // 17.3 kWh/100 km is 27.8 kWh/100 mi, so 278 Wh for one mile.
    expect(consumption(17.3, MI)).toBe("278 Wh/mi");
  });

  it("has nothing to say about a withheld figure", () => {
    expect(consumption(null, KM)).toBe("–");
    expect(consumption(undefined, MI)).toBe("–");
  });

  it("keeps a negative figure, which is a descent giving energy back", () => {
    expect(consumption(-2.5, KM)).toBe("-25 Wh/km");
  });

  it("still takes a precision, for anywhere a whole Wh is too coarse", () => {
    expect(consumption(17.34, KM, 1)).toBe("173.4 Wh/km");
  });
});

describe("consumptionValue", () => {
  it("converts without labelling, for chart axes and slider handles", () => {
    expect(consumptionValue(17.3, KM)).toBeCloseTo(173, 5);
    expect(consumptionValue(17.3, MI)).toBeCloseTo(278.4, 1);
    expect(consumptionValue(null, KM)).toBeNull();
  });

  it("round-trips the scale the drives filter sends back to the API", () => {
    // The slider reads in Wh and the API takes kWh/100 km, so `rangeParams` scales
    // by a tenth — by MILES_PER_KM/10 in miles. Whatever the handle shows must divide
    // back to the figure it was drawn from, or a filter excludes what it displays.
    for (const [units, scale] of [
      [KM, 1 / 10],
      [MI, 0.62137119223733 / 10],
    ] as const) {
      expect(consumptionValue(17.3, units)! * scale).toBeCloseTo(17.3, 5);
    }
  });
});

describe("duration", () => {
  it("has nothing to say about a missing or negative span (E6)", () => {
    expect(duration(null)).toBe("–");
    expect(duration(undefined)).toBe("–");
    expect(duration(-1)).toBe("–");
  });

  it("reads zero, and less than a second, as 0 s (E7)", () => {
    expect(duration(0)).toBe("0 s");
    expect(duration(0.9)).toBe("0 s");
  });

  it("names a single unit when the rest is zero (E8)", () => {
    expect(duration(45)).toBe("45 s");
    expect(duration(60)).toBe("1 min");
    expect(duration(3_600)).toBe("1 h");
  });

  it("names two units, coarsest first (E9)", () => {
    expect(duration(4_500)).toBe("1 h 15 min");
    expect(duration(11_100)).toBe("3 h 5 min");
  });

  it("skips a zero unit for the next non-zero one, and drops the rest unrounded (E10)", () => {
    expect(duration(3_605)).toBe("1 h 5 s");
    expect(duration(7_199)).toBe("1 h 59 min");
  });

  it("reaches days and weeks, weeks being the largest (E11)", () => {
    expect(duration(90_061)).toBe("1 d 1 h");
    expect(duration(1_209_600)).toBe("2 wk");
    expect(duration(691_200)).toBe("1 wk 1 d");
    expect(duration(52 * 604_800 + 3 * 86_400)).toBe("52 wk 3 d");
  });

  it("truncates fractional seconds rather than rounding", () => {
    expect(duration(59.99)).toBe("59 s");
  });

  it("feeds the kept range formatter the shape it expects (E12)", () => {
    expect(durationRangeText({ min: 38, max: 45 }, duration)).toBe("38–45 min");
    expect(durationRangeText({ min: 50, max: 75 }, duration)).toBe("50 min – 1 h 15 min");
  });

  it("keeps the since and hours helpers working on top of it", () => {
    expect(since(1_000_000 - 4_500_000, 1_000_000)).toBe("1 h 15 min");
    expect(hours(1.25)).toBe("1 h 15 min");
    expect(hours(null)).toBe("–");
  });
});

describe("temperatureDifference", () => {
  it("scales a gap into Fahrenheit without adding the offset", () => {
    expect(temperatureDifference(5, KM)).toContain("5.0 °C");
    expect(temperatureDifference(5, { ...KM, unitOfTemperature: "F" })).toContain("9.0 °F");
    expect(temperatureDifference(0, { ...KM, unitOfTemperature: "F" })).toContain("0.0 °F");
  });
});
