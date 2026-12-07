import type { GlobalSettingsDto, Period } from "@shared/api-types";
import { MIN_RANGE_SOC_POINTS } from "@shared/range";
import * as u from "@/lib/units";
import { bucketLabel, rangeSummary, type PeriodBucket } from "@/lib/statsPrep";
import { CHART_COLORS, SeriesChart, type Series } from "@/components/SeriesChart";
import { StatTiles } from "@/components/StatTiles";
import { InfoTip } from "@/components/InfoTip";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";

/**
 * How far the car really goes on a full battery, period by period, against what
 * the car itself says a full battery is worth. The gap between the two is mostly
 * the weather and the motorway, which is the thing worth seeing.
 */
export function RangeCard({
  loading,
  buckets,
  period,
  units,
  span,
  estimateKm,
}: {
  loading: boolean;
  buckets: PeriodBucket[];
  period: Period;
  units: GlobalSettingsDto;
  span: string;
  /** The car's own range at 100 %, from the battery health roll-up; null when unknown. */
  estimateKm: number | null | undefined;
}) {
  const summary = rangeSummary(buckets, units);
  const label = (bucket: PeriodBucket) => bucketLabel(bucket, period, units.timezone);
  const labelFor = (from: number) => {
    const bucket = buckets.find((b) => b.from === from);
    return bucket ? label(bucket) : "";
  };
  const estimateName = units.preferredRange === "ideal" ? "Car's ideal range" : "Car's rated range";

  const estimate = estimateKm == null ? null : Math.round(u.distanceValue(estimateKm, units));
  const data = summary.points.map((point) => ({ ...point, estimate }));
  const series: Series[] = [{ key: "range", label: "Real-world", color: CHART_COLORS.teal, unit: units.unitOfLength }];
  if (estimate != null) {
    series.push({
      key: "estimate",
      label: estimateName,
      color: CHART_COLORS.violet,
      unit: units.unitOfLength,
      dashed: true,
    });
  }

  const share =
    summary.overallKm != null && estimateKm
      ? `${Math.round((summary.overallKm / estimateKm) * 100)} % of ${units.preferredRange}`
      : null;
  const hasPoints = summary.points.some((point) => point.range != null);

  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle className="text-base">Real-world range</CardTitle>
          <InfoTip label="How real-world range is worked out">
            The distance driven divided by the share of the battery the drives used, scaled to a full battery: 300 km on
            75 % is 400 km. It counts only drives with a charge reading at both ends, and needs at least{" "}
            {MIN_RANGE_SOC_POINTS} % used in a period before it gives a figure, because the charge is read in whole
            percent.
          </InfoTip>
        </div>
        <CardDescription>On a full battery, from what the drives used, over {span}.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <StatTiles
          stats={[
            {
              label: "Real-world",
              value: loading ? "–" : u.distance(summary.overallKm, units),
              hint: loading ? null : share,
            },
            { label: estimateName, value: u.distance(estimateKm, units), hint: "at 100 %" },
            {
              label: "Best",
              value: loading ? "–" : u.distance(summary.best?.rangeAtFullKm, units),
              hint: loading ? null : summary.best ? label(summary.best) : null,
            },
            {
              label: "Lowest",
              value: loading ? "–" : u.distance(summary.worst?.rangeAtFullKm, units),
              hint: loading ? null : summary.worst ? label(summary.worst) : null,
            },
          ]}
        />
        {loading ? (
          <Skeleton className="h-[220px]" />
        ) : !hasPoints ? (
          <p className="py-8 text-center text-sm text-muted-foreground">
            Not enough driving with charge readings in this window yet.
          </p>
        ) : (
          <SeriesChart data={data} xKey="from" xFormatter={labelFor} series={series} breakGaps />
        )}
      </CardContent>
    </Card>
  );
}
