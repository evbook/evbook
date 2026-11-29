import type { ChargingStatsDto, GlobalSettingsDto } from "@shared/api-types";
import * as u from "@/lib/units";
import { cost, money, rate } from "@/lib/format";
import { dcCurveData, heatColor, perKwh, superchargerShare } from "@/lib/statsPrep";
import { CHART_COLORS, SeriesChart } from "@/components/SeriesChart";
import { SkeletonRows } from "@/components/TableSkeleton";
import { StatTiles } from "@/components/StatTiles";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { InfoTip } from "@/components/InfoTip";
import { PlacesLink } from "@/components/PlaceLinks";
import { editPlaceHref, PLACES_HREF } from "@/lib/placeLinks";

/** The Statistics page's charging cards, each over the same roll-up of the window. */

/**
 * What the electricity costs: per distance, per kWh on each side of the split,
 * and — for a car that names its chargers — the share spent at Superchargers.
 */
export function CostCard({
  data,
  units,
  span,
  superchargers,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  units: GlobalSettingsDto;
  span: string;
  /** Whether to show the share spent at Superchargers. */
  superchargers: boolean;
}) {
  const ac = data?.ac;
  const dc = data?.dc;
  const share = superchargerShare(data);
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle className="text-base">What the electricity costs</CardTitle>
          <InfoTip label="Reading these figures">
            Cost per {units.unitOfLength === "mi" ? "100 miles" : "100 km"} is the figure that compares against a petrol
            car; the AC and DC rates are what say whether charging at home is paying off.
          </InfoTip>
        </div>
        <CardDescription>Over {span}.</CardDescription>
      </CardHeader>
      <CardContent>
        <StatTiles
          stats={[
            {
              label: `Per ${units.unitOfLength === "mi" ? "100 mi" : "100 km"}`,
              value:
                data?.costPer100kmCents != null
                  ? money(
                      units.unitOfLength === "mi" ? data.costPer100kmCents / u.MILES_PER_KM : data.costPer100kmCents,
                      units.currency,
                    )
                  : "–",
              hint: "all charging, all driving",
            },
            {
              label: "AC per kWh",
              value: rate(perKwh(ac), units.currency),
              hint: ac?.count ? `${ac.count} sessions` : null,
            },
            {
              label: "DC per kWh",
              value: rate(perKwh(dc), units.currency),
              hint: dc?.count ? `${dc.count} sessions` : null,
            },
            ...(superchargers
              ? [
                  {
                    label: "At Superchargers",
                    value: share != null ? `${Math.round(share * 100)} %` : "–",
                    // A dash here can mean the car never reports which brand of charger it
                    // is plugged into, which is not the same as never having Supercharged.
                    hint:
                      share != null
                        ? "of what was spent"
                        : data?.superchargerCostCents == null
                          ? "this car does not report charger brand"
                          : "of what was spent",
                  },
                ]
              : []),
          ]}
        />
        {/* Every figure above leaves out what was never priced, so say how much that is. */}
        {data != null && data.unpricedCount > 0 && (
          <p className="mt-4 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
            <span>
              {data.unpricedCount === 1
                ? "1 session has no cost and is left out of these figures."
                : `${data.unpricedCount.toLocaleString()} sessions have no cost and are left out of these figures.`}
            </span>
            <PlacesLink to={PLACES_HREF}>Set what electricity costs in Places</PlacesLink>
          </p>
        )}
      </CardContent>
    </Card>
  );
}

export function AcDcCard({
  data,
  units,
  span,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  units: GlobalSettingsDto;
  span: string;
}) {
  const ac = data?.ac;
  const dc = data?.dc;
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">AC vs DC</CardTitle>
        <CardDescription>Where the energy came from, over {span}.</CardDescription>
      </CardHeader>
      <CardContent>
        <dl className="divide-y text-sm">
          {[
            ["AC sessions", ac ? String(ac.count) : "–"],
            ["AC energy", u.energy(ac?.energyKwh)],
            ["AC cost", cost(ac?.costCents, units.currency)],
            ["DC sessions", dc ? String(dc.count) : "–"],
            ["DC energy", u.energy(dc?.energyKwh)],
            ["DC cost", cost(dc?.costCents, units.currency)],
          ].map(([label, value]) => (
            <div key={label} className="flex items-baseline justify-between gap-4 py-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      </CardContent>
    </Card>
  );
}

export function TopLocationsCard({
  data,
  loading,
  units,
  span,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  loading: boolean;
  units: GlobalSettingsDto;
  span: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Top charging locations</CardTitle>
        <CardDescription>By energy delivered, over {span}.</CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        {!loading && (data?.topLocations.length ?? 0) === 0 ? (
          <p className="px-6 pb-6 text-sm text-muted-foreground">No charging sessions recorded yet.</p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Location</TableHead>
                <TableHead className="text-right">Sessions</TableHead>
                <TableHead className="text-right">Energy</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && <SkeletonRows columns={4} />}
              {(!loading ? (data?.topLocations ?? []) : []).map((location) => (
                <TableRow key={location.label}>
                  <TableCell className="max-w-48 truncate font-medium">{location.label}</TableCell>
                  <TableCell className="text-right tabular-nums">{location.count}</TableCell>
                  <TableCell className="text-right tabular-nums">{u.energy(location.energyKwh)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {location.costCents != null ? (
                      cost(location.costCents, units.currency)
                    ) : (
                      // No cost means no price where it happened: the dash becomes
                      // the way to set one — on the place, or by making it one.
                      <PlacesLink to={location.geofenceId != null ? editPlaceHref(location.geofenceId) : PLACES_HREF}>
                        {location.geofenceId != null ? "Set price" : "Add place"}
                      </PlacesLink>
                    )}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];

export function ChargeHeatmapCard({
  data,
  units,
  span,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  units: GlobalSettingsDto;
  span: string;
}) {
  // The heatmap is a fixed 7×24 grid, so the cells the API had nothing for have to
  // be filled in here — a sparse list would draw a lopsided week.
  const heatByCell = new Map((data?.heatmap ?? []).map((cell) => [`${cell.weekday}-${cell.hour}`, cell]));
  const busiestCell = Math.max(1, ...(data?.heatmap ?? []).map((cell) => cell.count));
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">When charging happens</CardTitle>
        <CardDescription>
          Sessions started over {span}, by day and hour in {units.timezone.replaceAll("_", " ")}.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 overflow-x-auto">
        {/*
          Fixed layout with the label column pinned: under auto layout the hour
          headings that are deliberately blank collapse to nothing and the ones
          that are not take the slack, so the columns come out different widths
          and the grid stops being a grid.
        */}
        <table className="w-full min-w-[30rem] table-fixed border-separate border-spacing-[3px] text-xs">
          <colgroup>
            <col className="w-10" />
          </colgroup>
          <thead>
            <tr>
              <th />
              {Array.from({ length: 24 }, (_, hour) => (
                <th key={hour} className="font-normal text-muted-foreground">
                  {/* Every third hour, or the labels collide on a phone. */}
                  {hour % 3 === 0 ? hour : ""}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {WEEKDAYS.map((name, index) => (
              <tr key={name}>
                <th scope="row" className="pr-1 text-right font-normal text-muted-foreground">
                  {name}
                </th>
                {Array.from({ length: 24 }, (_, hour) => {
                  const cell = heatByCell.get(`${index + 1}-${hour}`);
                  const count = cell?.count ?? 0;
                  return (
                    <td
                      key={hour}
                      className="p-0"
                      title={`${name} ${String(hour).padStart(2, "0")}:00 · ${count} ${
                        count === 1 ? "session" : "sessions"
                      }${cell?.energyKwh != null ? ` · ${u.energy(cell.energyKwh)}` : ""}`}
                    >
                      <div className="h-5 rounded-[4px]" style={{ background: heatColor(count, busiestCell) }} />
                    </td>
                  );
                })}
              </tr>
            ))}
          </tbody>
        </table>
        <div className="flex items-center justify-end gap-1.5 text-xs text-muted-foreground" aria-hidden="true">
          Fewer
          {[0, 0.25, 0.5, 0.75, 1].map((share) => (
            <span key={share} className="size-3 rounded-[3px]" style={{ background: heatColor(share, 1) }} />
          ))}
          More
        </div>
      </CardContent>
    </Card>
  );
}

export function DcTaperCard({
  data,
  loading,
  span,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  loading: boolean;
  span: string;
}) {
  const curveData = dcCurveData(data?.dcCurve ?? []);
  return (
    <Card>
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle className="text-base">The DC taper</CardTitle>
          <InfoTip label="About the taper">
            The shape of a fast charge with the noise of any single session averaged out.
          </InfoTip>
        </div>
        <CardDescription>Average power at each 10 % of the pack, across every DC session in {span}.</CardDescription>
      </CardHeader>
      <CardContent>
        {loading ? (
          <Skeleton className="h-[200px]" />
        ) : (
          <SeriesChart
            data={curveData}
            xKey="band"
            xFormatter={(value) => `${value} %`}
            series={[{ key: "power", label: "Power", color: CHART_COLORS.amber, unit: "kW" }]}
            height={200}
          />
        )}
      </CardContent>
    </Card>
  );
}

export function SpendCard({
  data,
  loading,
  units,
  span,
}: {
  /** Undefined while loading. */
  data: ChargingStatsDto | undefined;
  loading: boolean;
  units: GlobalSettingsDto;
  span: string;
}) {
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-base">Where the money goes</CardTitle>
        <CardDescription>
          The same places over {span}, ranked by spend rather than energy, which is rarely the same order.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        {!loading && (data?.topByCost.length ?? 0) === 0 ? (
          <p className="flex flex-wrap items-center gap-x-2 gap-y-1 px-6 pb-6 text-sm text-muted-foreground">
            No priced sessions yet. A charge is priced by the place it happens at.
            <PlacesLink to={PLACES_HREF}>Set what electricity costs in Places</PlacesLink>
          </p>
        ) : (
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Location</TableHead>
                <TableHead className="text-right">Sessions</TableHead>
                <TableHead className="text-right">Energy</TableHead>
                <TableHead className="text-right">Spent</TableHead>
                <TableHead className="text-right">Per kWh</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {loading && <SkeletonRows columns={5} />}
              {(!loading ? (data?.topByCost ?? []) : []).map((location) => (
                <TableRow key={location.label}>
                  <TableCell className="max-w-48 truncate font-medium">{location.label}</TableCell>
                  <TableCell className="text-right tabular-nums">{location.count}</TableCell>
                  <TableCell className="text-right tabular-nums">{u.energy(location.energyKwh)}</TableCell>
                  <TableCell className="text-right tabular-nums">{cost(location.costCents, units.currency)}</TableCell>
                  <TableCell className="text-right tabular-nums">
                    {location.costCents != null && location.pricedEnergyKwh
                      ? rate(location.costCents / location.pricedEnergyKwh, units.currency)
                      : "–"}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        )}
      </CardContent>
    </Card>
  );
}
