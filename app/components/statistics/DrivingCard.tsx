import type { DriveStatsDto, GlobalSettingsDto } from "@shared/api-types";
import * as u from "@/lib/units";
import { speedBandData } from "@/lib/statsPrep";
import { CHART_COLORS, SeriesChart } from "@/components/SeriesChart";
import { Place, placeText } from "@/components/Place";
import { SkeletonRows } from "@/components/TableSkeleton";
import { StatTiles } from "@/components/StatTiles";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { InfoTip } from "@/components/InfoTip";
import { AddPlaceLink } from "@/components/PlaceLinks";

/** How the car gets driven: typical figures, time at speed, and where drives end. */
export function DrivingCard({
  data,
  loading,
  units,
  span,
}: {
  /** Undefined while loading. */
  data: DriveStatsDto | undefined;
  loading: boolean;
  units: GlobalSettingsDto;
  span: string;
}) {
  const speedData = speedBandData(data?.speedBands ?? [], units);
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle className="text-base">How the car gets driven</CardTitle>
          <InfoTip label="How the rates are worked out">
            {data?.observedDays != null
              ? `Rates are per day across the ${Math.round(data.observedDays)} days that hold drives, not across the whole window, so a short history is not averaged away.`
              : "A rate needs more than one day of driving before it means anything."}
          </InfoTip>
        </div>
        <CardDescription>Over {span}.</CardDescription>
      </CardHeader>
      <CardContent className="space-y-6">
        <StatTiles
          stats={[
            {
              label: "Typical drive",
              value: u.distance(data?.medianDistanceKm, units, 1),
              hint: "median, not mean",
            },
            { label: "Ø per day", value: u.distance(data?.distancePerDayKm, units, 1) },
            {
              label: "On track for",
              value: u.distance(data?.projectedAnnualKm, units),
              hint: "a year at this rate",
            },
            { label: "Fastest", value: u.speed(data?.maxSpeedKmh, units) },
          ]}
        />

        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          <div>
            <p className="mb-2 text-sm font-medium">Time at speed</p>
            {loading ? (
              <Skeleton className="h-[180px]" />
            ) : (
              <SeriesChart
                kind="bar"
                data={speedData}
                xKey="from"
                xFormatter={(value) => String(value)}
                series={[{ key: "count", label: "Samples", color: CHART_COLORS.violet }]}
                height={180}
              />
            )}
            <p className="text-xs text-muted-foreground">
              Position samples per {units.unitOfLength === "mi" ? "12 mph" : "20 km/h"} band, while moving.
            </p>
          </div>

          <div>
            <p className="mb-2 text-sm font-medium">Where drives end</p>
            {!loading && (data?.topDestinations.length ?? 0) === 0 ? (
              <p className="py-8 text-center text-sm text-muted-foreground">No destinations recorded yet.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Destination</TableHead>
                    <TableHead className="text-right">Drives</TableHead>
                    <TableHead className="text-right">Distance</TableHead>
                    {/* Where a destination that is not a place yet offers to become one.
                        Its own column from sm up; on a phone, a line under the name, so
                        the figures are not pushed off the side of the card. */}
                    <TableHead className="hidden sm:table-cell">
                      <span className="sr-only">Place</span>
                    </TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {loading && <SkeletonRows columns={3} />}
                  {(!loading ? (data?.topDestinations ?? []) : []).map((destination) => (
                    <TableRow key={placeText(destination.label, destination.region)}>
                      <TableCell
                        className="max-w-56 truncate font-medium"
                        title={placeText(destination.label, destination.region)}
                      >
                        <Place label={destination.label} region={destination.region} />
                        {destination.geofenceId == null && (
                          <AddPlaceLink
                            latitude={destination.latitude}
                            longitude={destination.longitude}
                            name={destination.label}
                            className="mt-0.5 flex sm:hidden"
                          >
                            Name it
                          </AddPlaceLink>
                        )}
                      </TableCell>
                      <TableCell className="text-right tabular-nums">{destination.count}</TableCell>
                      <TableCell className="text-right tabular-nums">
                        {u.distance(destination.distanceKm, units)}
                      </TableCell>
                      <TableCell className="hidden text-right sm:table-cell">
                        {destination.geofenceId == null && (
                          <AddPlaceLink
                            latitude={destination.latitude}
                            longitude={destination.longitude}
                            name={destination.label}
                          >
                            Name it
                          </AddPlaceLink>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
