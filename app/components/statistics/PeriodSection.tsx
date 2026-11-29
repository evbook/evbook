import type { GlobalSettingsDto, Period } from "@shared/api-types";
import * as u from "@/lib/units";
import { cost, number, rate } from "@/lib/format";
import { bucketLabel, periodChartData, type PeriodBucket } from "@/lib/statsPrep";
import { CHART_COLORS, SeriesChart } from "@/components/SeriesChart";
import { SkeletonRows } from "@/components/TableSkeleton";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/**
 * The period charts and the table under them, over the buckets anything was
 * logged in — or a note when there are none. Oldest first in the charts,
 * newest first in the table.
 */
export function PeriodSection({
  loading,
  buckets,
  period,
  units,
}: {
  loading: boolean;
  buckets: PeriodBucket[];
  period: Period;
  units: GlobalSettingsDto;
}) {
  const chartData = periodChartData(buckets, units);
  const rows = [...buckets].reverse();
  const label = (bucket: PeriodBucket) => bucketLabel(bucket, period, units.timezone);
  const labelFor = (from: number) => {
    const bucket = buckets.find((b) => b.from === from);
    return bucket ? label(bucket) : "";
  };

  return (
    <>
      {/* Only the loaded-and-empty case collapses to a note; while loading, the
          two chart cards and the table hold their final shape. */}
      {!loading && buckets.length === 0 ? (
        <Card>
          <CardContent className="pt-6 text-sm text-muted-foreground">
            Nothing logged in this window yet. Statistics fill in as drives and charges accumulate.
          </CardContent>
        </Card>
      ) : (
        <>
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Distance and energy</CardTitle>
              </CardHeader>
              <CardContent>
                {loading ? (
                  <Skeleton className="h-[220px]" />
                ) : (
                  <SeriesChart
                    data={chartData}
                    xKey="from"
                    xFormatter={labelFor}
                    // Totals per period, so bars: a line between two months' totals
                    // draws a trend through days nobody drove, and the month still
                    // in progress read as a collapse rather than as a month so far.
                    series={[
                      {
                        key: "distance",
                        label: "Distance",
                        color: CHART_COLORS.blue,
                        unit: units.unitOfLength,
                        mark: "bar",
                      },
                      {
                        key: "energy",
                        label: "Charged",
                        color: CHART_COLORS.green,
                        unit: "kWh",
                        axis: "right",
                        mark: "bar",
                      },
                    ]}
                  />
                )}
              </CardContent>
            </Card>
            <Card>
              <CardHeader>
                <CardTitle className="text-base">Cost and consumption</CardTitle>
              </CardHeader>
              <CardContent>
                {loading ? (
                  <Skeleton className="h-[220px]" />
                ) : (
                  <SeriesChart
                    data={chartData}
                    xKey="from"
                    xFormatter={labelFor}
                    series={[
                      // The cost is a total and the consumption a rate: bars for
                      // the one, a line for the other.
                      { key: "cost", label: "Cost", color: CHART_COLORS.amber, unit: units.currency, mark: "bar" },
                      {
                        key: "consumption",
                        label: "Consumption",
                        color: CHART_COLORS.violet,
                        unit: `Wh/${units.unitOfLength}`,
                        axis: "right",
                      },
                    ]}
                  />
                )}
              </CardContent>
            </Card>
          </div>

          <Card>
            <CardContent className="p-0">
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Period</TableHead>
                    <TableHead className="text-right">Distance</TableHead>
                    <TableHead className="text-right">Time</TableHead>
                    <TableHead className="text-right">Drives</TableHead>
                    {/* The unit rides in the heading here rather than on every row, as
                        the neighbouring columns carry theirs — this table is read down
                        a column, and the figure changed scale when it changed unit. */}
                    <TableHead className="text-right">Consumption Wh/{units.unitOfLength}</TableHead>
                    <TableHead className="text-right">Charges</TableHead>
                    <TableHead className="text-right">Charged</TableHead>
                    <TableHead className="text-right">Cost</TableHead>
                    <TableHead className="text-right">Ø / kWh</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading && <SkeletonRows columns={9} />}
                  {rows.map((bucket) => (
                    <TableRow key={bucket.key}>
                      <TableCell className="font-medium">{label(bucket)}</TableCell>
                      <TableCell className="text-right tabular-nums">{u.distance(bucket.distanceKm, units)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {u.duration(bucket.durationMin != null ? bucket.durationMin * 60 : null)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{bucket.driveCount}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {number(u.consumptionValue(bucket.consumptionKwhPer100km, units), 0)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{bucket.chargeCount}</TableCell>
                      <TableCell className="text-right tabular-nums">{u.energy(bucket.energyChargedKwh)}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {cost(bucket.costCents, units.currency)}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">
                        {bucket.costPerKwhCents != null ? rate(bucket.costPerKwhCents, units.currency) : "–"}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            </CardContent>
          </Card>
        </>
      )}
    </>
  );
}
