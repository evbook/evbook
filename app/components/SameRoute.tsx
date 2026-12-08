import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { DriveDto, PlaceMatchDto, SameRouteDrivesDto, SameRouteDto, SameRouteFigure } from "@shared/api-types";
import { api } from "@/lib/api";
import * as u from "@/lib/units";
import { eventDuration, number } from "@/lib/format";
import { formatDate } from "@/lib/datetime";
import { useSettings } from "@/hooks/useAppSettings";
import { DateTime } from "@/components/DateTime";
import { Badge } from "@/components/ui/badge";
import { CardContent } from "@/components/ui/card";
import {
  RowChevron,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
  TableRowLink,
} from "@/components/ui/table";
import { SkeletonRows } from "@/components/TableSkeleton";
import {
  CapNote,
  PeerCard,
  PeerChartSwitch,
  PeerFigures,
  PeerListToggle,
  usePeerChart,
  useSorted,
  type FigureSpec,
} from "@/components/Peers";

/** A drive's average speed, from its distance and duration as the server works it out. */
const avgSpeed = (d: DriveDto) =>
  d.distanceKm != null && d.durationMin != null && d.durationMin > 0 ? (d.distanceKm * 60) / d.durationMin : null;

/** How the two ends were matched, said once for the pair. */
function matchText(match: { start: PlaceMatchDto; end: PlaceMatchDto }, radius: string): string {
  const { start, end } = match;
  if (start.kind === "geofence" && end.kind === "geofence") return "between the same two geo-fences";
  if (start.kind === "nearby" && end.kind === "nearby") return `starting and ending within ${radius} of this one`;
  return start.kind === "geofence"
    ? `from the same geo-fence, ending within ${radius} of this one`
    : `starting within ${radius} of this one, ending in the same geo-fence`;
}

/**
 * This drive against the car's other drives from the same start to the same
 * destination: figures beside their averages, and the drives themselves on
 * request. Nothing at all when an end of the drive has no place to match by.
 */
export function SameRoute({ driveId }: { driveId: number }) {
  const units = useSettings();
  const [open, setOpen] = useState(false);
  const [chart, setChart] = usePeerChart();
  const summary = useQuery({
    queryKey: ["drive", String(driveId), "same-route"],
    queryFn: () => api<SameRouteDto>(`/api/v1/drives/${driveId}/same-route`),
  });
  const list = useQuery({
    queryKey: ["drive", String(driveId), "same-route", "drives"],
    queryFn: () => api<SameRouteDrivesDto>(`/api/v1/drives/${driveId}/same-route/drives`),
    enabled: open,
  });

  if (summary.data && summary.data.match === null) return null;
  const data = summary.data?.match ? summary.data : null;

  const specs: FigureSpec<SameRouteFigure>[] = [
    {
      key: "consumptionKwhPer100km",
      label: "Consumption",
      format: (v) => u.consumption(v, units),
      better: "lower",
      scale: "ratio",
      low: "lowest",
      high: "highest",
    },
    {
      key: "durationMin",
      label: "Duration",
      format: (v) => u.duration(Math.round(v) * 60),
      better: "lower",
      scale: "ratio",
      low: "quickest",
      high: "slowest",
    },
    {
      key: "avgSpeedKmh",
      label: "Ø speed",
      format: (v) => u.speed(v, units),
      better: "higher",
      scale: "ratio",
      low: "slowest",
      high: "fastest",
    },
    {
      key: "energyUsedKwh",
      label: "Energy used",
      format: (v) => u.energy(v),
      better: "lower",
      scale: "ratio",
      low: "lowest",
      high: "highest",
    },
    {
      key: "distanceKm",
      label: "Distance",
      format: (v) => u.distance(v, units, 1),
      better: null,
      scale: "ratio",
      low: "shortest",
      high: "longest",
    },
    {
      key: "outsideTempAvg",
      label: "Ø outside temperature",
      format: (v) => u.temperature(v, units),
      formatGap: (v) => u.temperatureDifference(v, units),
      better: null,
      scale: "interval",
      same: 0.5,
      low: "coldest",
      high: "warmest",
    },
  ];

  const radius = u.distance(0.25, units, 2);
  const description = data ? (
    data.count === 0 ? (
      "No other drives along this route yet."
    ) : (
      <>
        {data.count === 1 ? "One other drive" : `${number(data.count, 0)} other drives`} {matchText(data.match, radius)}
        {data.firstAt != null && `, the first on ${formatDate(data.firstAt, "date", units.timezone)}`}.
      </>
    )
  ) : null;

  return (
    <PeerCard
      title="Same route"
      description={description}
      // Nothing is drawn against a single other one, so there is nothing to switch.
      action={data && data.count > 1 && <PeerChartSwitch value={chart} onChange={setChart} />}
      loading={summary.isLoading}
      failed={summary.isError}
    >
      {data && data.count > 0 && (
        <>
          <CardContent>
            <PeerFigures
              specs={specs}
              figures={data.figures}
              peers={data.peers}
              self={{ id: driveId, at: data.at }}
              chart={chart}
              thisLabel="This drive"
              hrefFor={(id) => `/drives/${id}`}
            />
          </CardContent>
          <PeerListToggle
            label={open ? "Hide the drives" : `Show the ${number(data.count + 1, 0)} drives on this route`}
            open={open}
            onToggle={() => setOpen((o) => !o)}
          >
            <RouteTable driveId={driveId} query={list} />
          </PeerListToggle>
        </>
      )}
    </PeerCard>
  );
}

function RouteTable({
  driveId,
  query,
}: {
  driveId: number;
  query: { data?: SameRouteDrivesDto; isLoading: boolean; isError: boolean };
}) {
  const units = useSettings();
  const { sorted, header } = useSorted(
    query.data?.drives ?? [],
    [
      { key: "date", value: (d) => d.startAt },
      { key: "duration", value: (d) => d.durationMin },
      { key: "distance", value: (d) => d.distanceKm },
      { key: "consumption", value: (d) => d.consumptionKwhPer100km },
      { key: "speed", value: avgSpeed },
      { key: "temp", value: (d) => d.outsideTempAvg },
    ],
    "date",
  );
  if (query.isError) return <p className="px-6 pb-4 text-sm text-muted-foreground">Could not load the drives.</p>;
  return (
    <>
      <Table label="Drives along this route">
        <TableHeader>
          <TableRow>
            <TableHead>{header("date", "Start", "left")}</TableHead>
            <TableHead className="text-right">{header("duration", "Duration")}</TableHead>
            <TableHead className="text-right">{header("distance", "Distance")}</TableHead>
            <TableHead className="text-right">{header("consumption", "Consumption")}</TableHead>
            <TableHead className="text-right">{header("speed", "Ø speed")}</TableHead>
            <TableHead className="text-right">{header("temp", "Outside")}</TableHead>
            <TableHead className="text-right">SoC</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {query.isLoading && <SkeletonRows columns={8} rows={3} />}
          {sorted.map((d) => {
            const current = d.id === driveId;
            const cells = (
              <>
                <TableCell>
                  {current ? (
                    <span className="font-medium">
                      <DateTime at={d.startAt} format="weekdayDate" />
                    </span>
                  ) : (
                    <Link to={`/drives/${d.id}`} viewTransition className="font-medium hover:underline">
                      <DateTime at={d.startAt} format="weekdayDate" />
                    </Link>
                  )}{" "}
                  {current && <Badge variant="default">This drive</Badge>}
                  <span className="block text-xs text-muted-foreground tabular-nums">
                    <DateTime at={d.startAt} format="time" />
                  </span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{eventDuration(d, u.duration)}</TableCell>
                <TableCell className="text-right tabular-nums">{u.distance(d.distanceKm, units, 1)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {u.consumption(d.consumptionKwhPer100km, units)}
                  <span className="block text-xs text-muted-foreground">{u.energy(d.energyUsedKwh)}</span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{u.speed(avgSpeed(d), units)}</TableCell>
                <TableCell className="text-right tabular-nums">{u.temperature(d.outsideTempAvg, units)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {d.startBatteryLevel != null && d.endBatteryLevel != null
                    ? `${d.startBatteryLevel} → ${d.endBatteryLevel}%`
                    : "–"}
                </TableCell>
              </>
            );
            return current ? (
              <TableRow key={d.id} className="bg-brand/5 hover:bg-brand/5" aria-current="page">
                {cells}
                <TableCell className="w-0" />
              </TableRow>
            ) : (
              <TableRowLink key={d.id} to={`/drives/${d.id}`}>
                {cells}
                <TableCell className="w-0 text-right">
                  <RowChevron to={`/drives/${d.id}`} />
                </TableCell>
              </TableRowLink>
            );
          })}
        </TableBody>
      </Table>
      {query.data && <CapNote shown={query.data.drives.length} total={query.data.total} noun="drives" />}
    </>
  );
}
