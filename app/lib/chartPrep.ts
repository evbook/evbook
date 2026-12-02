/**
 * What `SeriesChart` works out from its data before drawing anything: the fitted
 * line for an estimated series, and the bounds each axis is drawn over. Pure, so
 * the chart can hold on to the result while only the hover changes, and so the
 * rules are testable without drawing a chart.
 */
import { paddedBounds } from "./axis";
import { trendLine } from "./smooth";

export type ChartRow = Record<string, number | null>;

/** What these helpers read of a series; `SeriesChart`'s `Series` has more. */
export interface PrepSeries {
  key: string;
  unit?: string;
  mark?: "bar";
}

/** The row key a series' fitted line is stored under, beside its samples. */
export function fitKey(key: string): string {
  return `${key}__fit`;
}

/**
 * The rows with a fitted line added for every series that has enough samples
 * to fit, and which series those are.
 *
 * The fit is made in whichever space the chart draws in. With a domain the
 * x-axis is proportional, so the samples' own x values are what the reader sees
 * and what the fit should weight by; without one the axis is categorical and
 * spaces samples evenly, and a fit weighted by real distance would sit flat
 * across a cluster of sessions and then step at the gap the axis is not drawing.
 *
 * A series with too few samples to fit keeps the ordinary line. Faint points and
 * no line at all would be the chart saying it has nothing, when what it has is a
 * handful of measurements — few enough to read one by one. With nothing fitted
 * the rows are the caller's own, untouched.
 */
export function withFits(
  data: ChartRow[],
  series: readonly PrepSeries[],
  xKey: string,
  proportional: boolean,
): { rows: ChartRow[]; fitted: Set<string> } {
  const xs = proportional
    ? data.map((row) => (typeof row[xKey] === "number" ? row[xKey] : NaN))
    : data.map((_, index) => index);
  const fits = series.map((s) =>
    trendLine(
      xs,
      data.map((row) => row[s.key] ?? null),
    ),
  );
  const fitted = new Set(series.filter((_, i) => fits[i]?.some((value) => value != null)).map((s) => s.key));
  if (fitted.size === 0) return { rows: data, fitted };
  const rows = data.map((row, index) => {
    const next = { ...row };
    series.forEach((s, i) => {
      if (fitted.has(s.key)) next[fitKey(s.key)] = fits[i]![index] ?? null;
    });
    return next;
  });
  return { rows, fitted };
}

/** Every finite number the rows hold under `keys`. */
function valuesOf(rows: ChartRow[], keys: string[]): number[] {
  return rows
    .flatMap((row) => keys.map((key) => row[key]))
    .filter((value): value is number => typeof value === "number" && Number.isFinite(value));
}

/**
 * The ends padding may not push a scale past: a percentage stops at 100, and
 * nothing measured in a physical unit here goes below zero unless it already does.
 */
function limitFor(own: readonly PrepSeries[], values: number[]): [number, number] {
  return own.every((s) => s.unit === "%") ? [0, 100] : [values.some((value) => value < 0) ? -Infinity : 0, Infinity];
}

/**
 * The bounds one side's axis is drawn over, before rounding to ticks. The fit
 * counts as well as the samples: a slope read off the last of them can sit a
 * little outside their range, and an axis that ignored it would clip the line.
 *
 * A side holding bars is read from zero: shortening a bar's floor exaggerates
 * the difference between two of them.
 */
export function sideBounds(
  rows: ChartRow[],
  own: readonly PrepSeries[],
  fitted: ReadonlySet<string>,
): [number, number] | undefined {
  const keys = own.flatMap((s) => (fitted.has(s.key) ? [s.key, fitKey(s.key)] : [s.key]));
  const values = valuesOf(rows, keys);
  const padded = paddedBounds(values, limitFor(own, values));
  const barred = own.some((s) => s.mark === "bar");
  return barred && padded ? [Math.min(0, padded[0]), padded[1]] : padded;
}

/**
 * The full-height band an own-scale series — or a scale group of them — is
 * stretched over. Padded as an axis is: these are measurements, and each
 * deserves the whole panel — it is only the axis they have given up.
 */
export function ownScaleDomain(rows: ChartRow[], own: readonly PrepSeries[]): [number, number] | undefined {
  const values = valuesOf(
    rows,
    own.map((s) => s.key),
  );
  return paddedBounds(values, limitFor(own, values));
}

/** Whether a sample has no neighbour on either side, so a gap-breaking line would leave it undrawn. */
export function isIsolated(data: ChartRow[], key: string, index: number): boolean {
  return data[index]?.[key] != null && data[index - 1]?.[key] == null && data[index + 1]?.[key] == null;
}
