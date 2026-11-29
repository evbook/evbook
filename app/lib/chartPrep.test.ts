import { describe, expect, it } from "bun:test";
import { fitKey, isIsolated, ownScaleDomain, sideBounds, withFits, type ChartRow } from "./chartPrep";

/**
 * What the series chart works out before it draws: the fit for an estimated
 * series, and the band each scale spans. The rules here are about what an axis
 * is allowed to claim — a percentage never past 100, a bar never off its zero,
 * a fitted line never clipped by an axis that only looked at the samples.
 */

const rows = (values: (number | null)[], key = "v"): ChartRow[] => values.map((value, at) => ({ at, [key]: value }));

describe("withFits", () => {
  it("adds a fitted line beside a series with enough samples, and leaves its samples alone", () => {
    const data = rows([75, 74.6, 75.2, 74.4, 74.9, 74.1, 74.5, 73.9]);
    const { rows: out, fitted } = withFits(data, [{ key: "v" }], "at", true);
    expect([...fitted]).toEqual(["v"]);
    expect(out.map((row) => row.v)).toEqual(data.map((row) => row.v));
    expect(out.every((row) => typeof row[fitKey("v")] === "number")).toBe(true);
    // A copy: the caller's rows are what a hover hands back, so they stay theirs.
    expect(data[0]).not.toHaveProperty(fitKey("v"));
  });

  it("hands back the caller's own rows when nothing has enough samples to fit", () => {
    const data = rows([75, 74]);
    const result = withFits(data, [{ key: "v" }], "at", true);
    expect(result.fitted.size).toBe(0);
    expect(result.rows).toBe(data);
  });
});

describe("sideBounds", () => {
  it("pads a series' range, but not past 100 for a percentage", () => {
    const [low, high] = sideBounds(rows([20, 99]), [{ key: "v", unit: "%" }], new Set())!;
    expect(low).toBeLessThan(20);
    expect(high).toBe(100);
  });

  it("does not pad a physical quantity below zero", () => {
    expect(sideBounds(rows([1, 50]), [{ key: "v", unit: "kW" }], new Set())![0]).toBe(0);
  });

  it("lets a quantity that does go negative keep its padding below", () => {
    expect(sideBounds(rows([-20, 50]), [{ key: "v", unit: "kW" }], new Set())![0]).toBeLessThan(-20);
  });

  it("reads a side holding bars from zero", () => {
    expect(sideBounds(rows([40, 50]), [{ key: "v", mark: "bar" }], new Set())![0]).toBe(0);
  });

  it("takes in the fitted line as well as the samples", () => {
    const data: ChartRow[] = [
      { v: 10, [fitKey("v")]: 5 },
      { v: 12, [fitKey("v")]: 20 },
    ];
    const withFit = sideBounds(data, [{ key: "v" }], new Set(["v"]))!;
    const without = sideBounds(data, [{ key: "v" }], new Set())!;
    expect(withFit[1]).toBeGreaterThan(without[1]);
  });

  it("has nothing to span when nothing was read", () => {
    expect(sideBounds(rows([null, null]), [{ key: "v" }], new Set())).toBeUndefined();
  });
});

describe("ownScaleDomain", () => {
  it("spans the whole group, so a gap between two lines stays a gap", () => {
    const data: ChartRow[] = [
      { min: 20, max: 24 },
      { min: 21, max: 30 },
    ];
    const [low, high] = ownScaleDomain(data, [{ key: "min" }, { key: "max" }])!;
    expect(low).toBeLessThan(20);
    expect(high).toBeGreaterThan(30);
  });
});

describe("isIsolated", () => {
  it("marks only a sample with a gap on both sides", () => {
    const data = rows([1, null, 3, null, 5, 6]);
    expect([0, 1, 2, 3, 4, 5].map((i) => isIsolated(data, "v", i))).toEqual([true, false, true, false, false, false]);
  });
});
