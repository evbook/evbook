import { describe, expect, it } from "bun:test";
import type { ChargingStatsDto } from "@shared/api-types";
import {
  bucketLabel,
  bucketsWithData,
  heatColor,
  perKwh,
  periodChartData,
  periodTotals,
  rangeSummary,
  speedBandData,
  superchargerShare,
  type PeriodBucket,
} from "./statsPrep";
import { DEFAULT_UNITS, type Units } from "./units";

/**
 * The Statistics page's figures before they are drawn. The rules worth holding:
 * an unknown stays unknown rather than becoming a zero, and a miles reader gets
 * converted numbers, not kilometres wearing a "mi" label.
 */

const MILES: Units = { ...DEFAULT_UNITS, unitOfLength: "mi" };

const bucket = (over: Partial<PeriodBucket> = {}): PeriodBucket => ({
  key: "2026-07",
  label: "July 2026",
  from: Date.UTC(2026, 6, 1),
  driveCount: 1,
  distanceKm: 100,
  durationMin: 60,
  energyUsedKwh: 15,
  consumptionKwhPer100km: 15,
  socUsedPoints: 25,
  socUsedDistanceKm: 100,
  rangeAtFullKm: 400,
  chargeCount: 1,
  energyChargedKwh: 20,
  costCents: 600,
  pricedEnergyKwh: 20,
  costPerKwhCents: 30,
  costPer100kmCents: 450,
  ...over,
});

describe("bucketsWithData", () => {
  it("leaves out a period nothing was logged in", () => {
    const empty = bucket({ driveCount: 0, chargeCount: 0 });
    const charged = bucket({ driveCount: 0 });
    expect(bucketsWithData([empty, charged])).toEqual([charged]);
  });
});

describe("periodChartData", () => {
  it("converts distance and consumption for a miles reader", () => {
    const [row] = periodChartData([bucket()], MILES);
    expect(row!.distance).toBe(62);
    // More Wh per mile than per km: the figure goes up, not down.
    expect(row!.consumption).toBe(241);
  });

  it("keeps an unknown figure unknown", () => {
    const [row] = periodChartData([bucket({ distanceKm: null, costCents: null })], DEFAULT_UNITS);
    expect(row!.distance).toBeNull();
    expect(row!.cost).toBeNull();
  });

  it("charts cost in whole currency units", () => {
    expect(periodChartData([bucket({ costCents: 1234 })], DEFAULT_UNITS)[0]!.cost).toBe(12.34);
  });
});

describe("speedBandData", () => {
  it("moves a band's floor into miles rather than relabelling it", () => {
    expect(speedBandData([{ fromKmh: 20, count: 3 }], MILES)).toEqual([{ from: 12, count: 3 }]);
    expect(speedBandData([{ fromKmh: 20, count: 3 }], DEFAULT_UNITS)).toEqual([{ from: 20, count: 3 }]);
  });
});

describe("rangeSummary", () => {
  it("takes the window's range from the sums, not from an average of the buckets' ranges", () => {
    const summer = bucket({ from: 1, socUsedPoints: 75, socUsedDistanceKm: 300, rangeAtFullKm: 400 });
    const winter = bucket({ from: 2, socUsedPoints: 10, socUsedDistanceKm: 25, rangeAtFullKm: 250 });
    const summary = rangeSummary([summer, winter], DEFAULT_UNITS);
    // 325 km on 85 points; the mean of the two ranges would say 325 km on a full battery.
    expect(summary.overallKm).toBeCloseTo(382.35, 1);
    expect(summary.best).toBe(summer);
    expect(summary.worst).toBe(winter);
  });

  it("charts a bucket too thin to measure as a gap, and converts for a miles reader", () => {
    const summary = rangeSummary([bucket(), bucket({ socUsedPoints: 2, rangeAtFullKm: null })], MILES);
    expect(summary.points.map((p) => p.range)).toEqual([249, null]);
    // One measured bucket is the best but not also the worst.
    expect(summary.worst).toBeNull();
  });
});

describe("periodTotals", () => {
  it("sums what is known and stays unknown when nothing is", () => {
    const totals = periodTotals([bucket({ costCents: null }), bucket({ costCents: null, distanceKm: 50 })]);
    expect(totals.distanceKm).toBe(150);
    expect(totals.costCents).toBeNull();
  });
});

describe("perKwh and superchargerShare", () => {
  const side = { count: 2, energyKwh: 40, costCents: 900, pricedEnergyKwh: 30, durationMin: 90 };

  it("divides by the priced energy, so an unpriced session is not free", () => {
    expect(perKwh(side)).toBe(30);
    expect(perKwh({ ...side, pricedEnergyKwh: 0 })).toBeNull();
    expect(perKwh(undefined)).toBeNull();
  });

  it("has no share without a total to take it of", () => {
    const charging = { superchargerCostCents: 250, totalCostCents: 1000 } as ChargingStatsDto;
    expect(superchargerShare(charging)).toBe(0.25);
    expect(superchargerShare({ ...charging, totalCostCents: 0 })).toBeNull();
    expect(superchargerShare({ ...charging, superchargerCostCents: null })).toBeNull();
    expect(superchargerShare(undefined)).toBeNull();
  });
});

describe("bucketLabel", () => {
  it("names a year and an ISO week by the server's label", () => {
    expect(bucketLabel(bucket({ key: "2026", label: "2026" }), "year", "UTC")).toBe("2026");
    expect(bucketLabel(bucket({ key: "2026-W30", label: "2026-W30" }), "week", "UTC")).toBe("2026-W30");
  });

  it("names a week that starts on another day by its date, not the server's words", () => {
    const sunday = bucket({ key: "W2026-07-19", label: "19 Jul 2026", from: Date.UTC(2026, 6, 19) });
    expect(bucketLabel(sunday, "week", "UTC")).toBe(bucketLabel({ ...sunday, key: "x", label: "y" }, "day", "UTC"));
  });
});

describe("heatColor", () => {
  it("gives an hour nothing started in the neutral well", () => {
    expect(heatColor(0, 5)).toContain("--foreground");
  });

  it("is strongest at the busiest hour", () => {
    expect(heatColor(5, 5)).toContain("100%");
    expect(heatColor(1, 5)).toContain("38%");
  });
});
