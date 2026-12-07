/**
 * The Statistics page's figures, worked out from what the API sends before
 * anything is drawn: chart rows in the reader's units, totals that stay unknown
 * rather than zero, and the shares and rates the cards quote. Pure, so the
 * rules are tested here rather than read off a rendered page.
 */
import type { ChargingStatsDto, DriveStatsDto, Period, PeriodStatsDto } from "@shared/api-types";
import { formatDate } from "./datetime";
import { rangeAtFullKm } from "@shared/range";
import { sumKnown } from "./format";
import * as u from "./units";

export type PeriodBucket = PeriodStatsDto["buckets"][number];
type ChargingSide = ChargingStatsDto["ac"];

/** The buckets anything was logged in; empty ones would draw as zeros nobody measured. */
export function bucketsWithData(buckets: readonly PeriodBucket[]): PeriodBucket[] {
  return buckets.filter((b) => b.driveCount > 0 || b.chargeCount > 0);
}

/** One row per bucket for the two period charts, in the reader's units. */
export function periodChartData(buckets: readonly PeriodBucket[], units: u.Units) {
  return buckets.map((b) => ({
    from: b.from,
    distance: b.distanceKm == null ? null : Math.round(u.distanceValue(b.distanceKm, units)),
    energy: b.energyChargedKwh != null ? Math.round(b.energyChargedKwh) : null,
    cost: b.costCents != null ? Math.round(b.costCents) / 100 : null,
    // Converted, not just relabelled: the axis is Wh per unit of the chosen distance.
    // Whole watt-hours — a tenth of a Wh per km is below the noise.
    consumption: roundOrNull(u.consumptionValue(b.consumptionKwhPer100km, units)),
  }));
}

function roundOrNull(value: number | null): number | null {
  return value == null ? null : Math.round(value);
}

/**
 * Bands are km/h from the API. The axis is labelled in the configured unit, so
 * the band floor is converted rather than relabelled — a "20" tick on a miles
 * chart would otherwise be a 20 km/h band wearing an mph label.
 */
/**
 * The real-world range card's figures: one point per bucket, the range over the
 * whole window, and the best and worst buckets. The window's figure is worked out
 * from the summed distance and charge, not averaged from the buckets' ranges — a
 * month of 40 km would otherwise count as much as a month of 4,000.
 */
export function rangeSummary(buckets: readonly PeriodBucket[], units: u.Units) {
  const measured = buckets.filter((b) => b.rangeAtFullKm != null);
  const byRange = [...measured].sort((a, b) => a.rangeAtFullKm! - b.rangeAtFullKm!);
  return {
    points: buckets.map((b) => ({
      from: b.from,
      range: b.rangeAtFullKm == null ? null : Math.round(u.distanceValue(b.rangeAtFullKm, units)),
    })),
    overallKm: rangeAtFullKm(
      sumKnown(buckets.map((b) => b.socUsedDistanceKm)),
      sumKnown(buckets.map((b) => b.socUsedPoints)),
    ),
    best: byRange.at(-1) ?? null,
    worst: byRange.length > 1 ? byRange[0]! : null,
  };
}

export function speedBandData(bands: DriveStatsDto["speedBands"], units: u.Units) {
  return bands.map((band) => ({
    from: units.unitOfLength === "mi" ? Math.round(u.distanceValue(band.fromKmh, units)) : band.fromKmh,
    count: band.count,
  }));
}

/**
 * Each total over the buckets that have the figure; unknown when none does, so
 * a year nobody priced a charge in reads as unpriced rather than as free.
 */
export function periodTotals(buckets: readonly PeriodBucket[]) {
  return {
    distanceKm: sumKnown(buckets.map((b) => b.distanceKm)),
    energyChargedKwh: sumKnown(buckets.map((b) => b.energyChargedKwh)),
    costCents: sumKnown(buckets.map((b) => b.costCents)),
    pricedEnergyKwh: sumKnown(buckets.map((b) => b.pricedEnergyKwh)),
    durationMin: sumKnown(buckets.map((b) => b.durationMin)),
  };
}

/**
 * How far back the chosen grouping reaches, in words (see `statsWindow`). Every
 * card says it: they used to say "over the last year" or nothing at all, and
 * neither was true of a page whose window moves with the selector.
 */
export function spanLabel(period: Period): string {
  return period === "day"
    ? "the last 30 days"
    : period === "week"
      ? "the last year"
      : period === "month"
        ? "the last two years"
        : "the last ten years";
}

/**
 * Cost per kWh for one side of the AC/DC split, in cents, recomputed from its
 * own two sums — over the priced sessions' energy, so an unpriced session is not free.
 */
export function perKwh(side: ChargingSide | undefined): number | null {
  return side?.costCents != null && side.pricedEnergyKwh ? side.costCents / side.pricedEnergyKwh : null;
}

/** The share of spending that went to Superchargers, or null when it is not known. */
export function superchargerShare(charging: ChargingStatsDto | undefined): number | null {
  return charging?.superchargerCostCents != null && charging.totalCostCents
    ? charging.superchargerCostCents / charging.totalCostCents
    : null;
}

/** The DC taper's rows: whole kilowatts at each band of the pack. */
export function dcCurveData(curve: ChargingStatsDto["dcCurve"]) {
  return curve.map((point) => ({
    band: point.band,
    power: point.avgPowerKw != null ? Math.round(point.avgPowerKw) : null,
  }));
}

/**
 * A heatmap cell's fill: the charging colour, stronger the busier the hour, and a
 * neutral well for an hour nothing started in. A mix of the colour into the card
 * rather than opacity on a fixed one, so "stronger is busier" reads the same way
 * in both themes — the old scale faded the primary colour, which is near black
 * on a light page and near white on a dark one, so the dark theme read inverted.
 */
export function heatColor(count: number, busiest: number): string {
  if (count === 0) return "color-mix(in oklch, var(--foreground) 5%, transparent)";
  const share = busiest > 0 ? count / busiest : 0;
  return `color-mix(in oklch, var(--success) ${Math.round(22 + 78 * share)}%, transparent)`;
}

/**
 * A bucket's name, in the reader's locale, rather than the label the API sends:
 * that one is written by the server, which cannot know how this browser writes a
 * date. A week keeps its ISO name ("2026-W30"), which is the server's key and no
 * date at all — unless weeks start on another day, when the server names it by
 * the date it begins on.
 */
export function bucketLabel(
  bucket: { key: string; label: string; from: number },
  period: Period,
  timezone: string,
): string {
  return period === "day" || (period === "week" && bucket.label !== bucket.key)
    ? formatDate(bucket.from, "date", timezone)
    : period === "month"
      ? formatDate(bucket.from, "longMonth", timezone)
      : bucket.label;
}
