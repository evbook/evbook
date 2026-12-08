import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import type { ChargeDto, SamePlaceChargesDto, SamePlaceDto, SamePlaceFigure } from "@shared/api-types";
import { api } from "@/lib/api";
import * as u from "@/lib/units";
import { cost, eventDuration, money, number, rate } from "@/lib/format";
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

/** The session's energy as every figure on the page takes it: the larger of the two the car reported. */
const energyOf = (c: ChargeDto) =>
  c.energyAddedKwh == null && c.energyUsedKwh == null ? null : Math.max(c.energyAddedKwh ?? 0, c.energyUsedKwh ?? 0);

/** Energy over plugged-in time, as the comparison's average power is worked out. */
const avgPower = (c: ChargeDto) => {
  const energy = energyOf(c);
  return energy != null && c.durationMin != null && c.durationMin > 0 ? (energy * 60) / c.durationMin : null;
};

/**
 * This session against the car's other sessions at the same place: figures
 * beside their averages, and the sessions themselves on request. Nothing at
 * all when the session has no place to match by.
 */
export function SamePlace({ chargeId }: { chargeId: number }) {
  const units = useSettings();
  const [open, setOpen] = useState(false);
  const [chart, setChart] = usePeerChart();
  const summary = useQuery({
    queryKey: ["charge", String(chargeId), "same-place"],
    queryFn: () => api<SamePlaceDto>(`/api/v1/charges/${chargeId}/same-place`),
  });
  const list = useQuery({
    queryKey: ["charge", String(chargeId), "same-place", "charges"],
    queryFn: () => api<SamePlaceChargesDto>(`/api/v1/charges/${chargeId}/same-place/charges`),
    enabled: open,
  });

  if (summary.data && summary.data.match === null) return null;
  const data = summary.data?.match ? summary.data : null;

  const specs: FigureSpec<SamePlaceFigure>[] = [
    {
      key: "costPerKwhCents",
      label: "Price per kWh",
      format: (v) => rate(v, units.currency),
      better: "lower",
      scale: "ratio",
      low: "cheapest",
      high: "most expensive",
    },
    {
      key: "costCents",
      label: "Cost",
      format: (v) => money(v, units.currency),
      // A small top-up is cheap without being a good deal: the price per kWh says that.
      better: null,
      scale: "ratio",
      low: "cheapest",
      high: "most expensive",
    },
    {
      key: "avgPowerKw",
      label: "Ø power",
      format: (v) => `${number(v, 1)} kW`,
      better: "higher",
      scale: "ratio",
      low: "slowest",
      high: "fastest",
    },
    {
      key: "energyKwh",
      label: "Energy",
      format: (v) => u.energy(v),
      better: null,
      scale: "ratio",
      low: "smallest",
      high: "largest",
    },
    {
      key: "durationMin",
      label: "Duration",
      format: (v) => u.duration(Math.round(v) * 60),
      better: null,
      scale: "ratio",
      low: "shortest",
      high: "longest",
    },
    {
      key: "batteryAddedPct",
      label: "Battery added",
      format: (v) => `${number(v, 0)} %`,
      formatGap: (v) => `${number(v, 0)} pts`,
      better: null,
      scale: "interval",
      same: 1,
      low: "smallest",
      high: "largest",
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

  const description = data ? (
    data.count === 0 ? (
      "No other charging sessions here yet."
    ) : (
      <>
        {data.count === 1 ? "One other session" : `${number(data.count, 0)} other sessions`}{" "}
        {data.match.kind === "geofence"
          ? "in the same geo-fence"
          : `within ${u.distance(data.match.radiusM / 1000, units, 2)} of this one`}
        {data.firstAt != null && `, the first on ${formatDate(data.firstAt, "date", units.timezone)}`}.
      </>
    )
  ) : null;

  return (
    <PeerCard
      title="Same place"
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
              self={{ id: chargeId, at: data.at }}
              chart={chart}
              thisLabel="This session"
              hrefFor={(id) => `/charges/${id}`}
            />
          </CardContent>
          <PeerListToggle
            label={open ? "Hide the sessions" : `Show the ${number(data.count + 1, 0)} sessions here`}
            open={open}
            onToggle={() => setOpen((o) => !o)}
          >
            <PlaceTable chargeId={chargeId} query={list} />
          </PeerListToggle>
        </>
      )}
    </PeerCard>
  );
}

function PlaceTable({
  chargeId,
  query,
}: {
  chargeId: number;
  query: { data?: SamePlaceChargesDto; isLoading: boolean; isError: boolean };
}) {
  const units = useSettings();
  const { sorted, header } = useSorted(
    query.data?.charges ?? [],
    [
      { key: "date", value: (c) => c.startAt },
      { key: "energy", value: energyOf },
      { key: "duration", value: (c) => c.durationMin },
      { key: "power", value: avgPower },
      { key: "cost", value: (c) => c.costCents },
      { key: "rate", value: (c) => c.costPerKwhCents },
      { key: "temp", value: (c) => c.outsideTempAvg },
    ],
    "date",
  );
  if (query.isError) return <p className="px-6 pb-4 text-sm text-muted-foreground">Could not load the sessions.</p>;
  return (
    <>
      <Table label="Charging sessions at this place">
        <TableHeader>
          <TableRow>
            <TableHead>{header("date", "Start", "left")}</TableHead>
            <TableHead className="text-right">{header("energy", "Energy")}</TableHead>
            <TableHead className="text-right">{header("duration", "Duration")}</TableHead>
            <TableHead className="text-right">{header("power", "Ø power")}</TableHead>
            <TableHead className="text-right">SoC</TableHead>
            <TableHead className="text-right">
              {header("cost", "Cost")}
              <span className="block font-normal">{header("rate", "per kWh")}</span>
            </TableHead>
            <TableHead className="text-right">{header("temp", "Outside")}</TableHead>
            <TableHead />
          </TableRow>
        </TableHeader>
        <TableBody>
          {query.isLoading && <SkeletonRows columns={8} rows={3} />}
          {sorted.map((c) => {
            const current = c.id === chargeId;
            const power = avgPower(c);
            const cells = (
              <>
                <TableCell>
                  {current ? (
                    <span className="font-medium">
                      <DateTime at={c.startAt} format="weekdayDate" />
                    </span>
                  ) : (
                    <Link to={`/charges/${c.id}`} viewTransition className="font-medium hover:underline">
                      <DateTime at={c.startAt} format="weekdayDate" />
                    </Link>
                  )}{" "}
                  {current && <Badge variant="default">This session</Badge>}
                  <span className="block text-xs text-muted-foreground tabular-nums">
                    <DateTime at={c.startAt} format="time" />
                  </span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{u.energy(energyOf(c))}</TableCell>
                <TableCell className="text-right tabular-nums">{eventDuration(c, u.duration)}</TableCell>
                <TableCell className="text-right tabular-nums">
                  {power != null ? `${number(power, 1)} kW` : "–"}
                  <span className="block text-xs text-muted-foreground">
                    {c.maxPowerKw != null ? `max ${u.power(c.maxPowerKw)}` : ""}
                  </span>
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {c.startBatteryLevel != null && c.endBatteryLevel != null
                    ? `${c.startBatteryLevel} → ${c.endBatteryLevel}%`
                    : "–"}
                </TableCell>
                <TableCell className="text-right tabular-nums">
                  {cost(c.costCents, units.currency, c.costMaxCents)}
                  <span className="block text-xs text-muted-foreground">
                    {c.costPerKwhCents != null ? rate(c.costPerKwhCents, units.currency) : ""}
                  </span>
                </TableCell>
                <TableCell className="text-right tabular-nums">{u.temperature(c.outsideTempAvg, units)}</TableCell>
              </>
            );
            return current ? (
              <TableRow key={c.id} className="bg-brand/5 hover:bg-brand/5" aria-current="page">
                {cells}
                <TableCell className="w-0" />
              </TableRow>
            ) : (
              <TableRowLink key={c.id} to={`/charges/${c.id}`}>
                {cells}
                <TableCell className="w-0 text-right">
                  <RowChevron to={`/charges/${c.id}`} />
                </TableCell>
              </TableRowLink>
            );
          })}
        </TableBody>
      </Table>
      {query.data && <CapNote shown={query.data.charges.length} total={query.data.total} noun="sessions" />}
    </>
  );
}
