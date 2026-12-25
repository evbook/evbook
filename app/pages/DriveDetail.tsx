import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { ArrowLeft, Download, Plus } from "lucide-react";
import type { CameraPassDto, DriveDetailDto } from "@shared/api-types";
import { api } from "@/lib/api";
import { newPlaceHref } from "@/lib/placeLinks";
import * as u from "@/lib/units";
import { eventDateline, eventDuration, number } from "@/lib/format";
import { ReconstructedBadge } from "@/components/Reconstructed";
import {
  DEFAULT_DRIVE_CHART,
  DRIVE_CHART_SERIES,
  readDriveChart,
  saveDriveChart,
  type DriveChartPrefs,
  type DriveChartSeriesKey,
} from "@/lib/driveChartStore";
import { cn } from "@/lib/utils";
import { useSettings } from "@/hooks/useAppSettings";
import { PlacePair } from "@/components/Place";
import { RouteMap, type RouteCursorHandle } from "@/components/RouteMap";
import {
  CHART_COLORS,
  SeriesChart,
  SeriesTooltip,
  type ChartHighlightHandle,
  type Series,
} from "@/components/SeriesChart";
import { SameRoute } from "@/components/SameRoute";
import { StatTiles } from "@/components/StatTiles";
import { Segmented } from "@/components/ui/segmented";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { formatDate } from "@/lib/datetime";
import { routeCoverage, trackStretches } from "@/lib/geo";

/**
 * What sits under the consumption tile. When the drive was too short to divide by,
 * the tile reads "–", and "0.0 kWh used" beneath it would look like a fault rather
 * than a refusal — so say which it is, and at a precision that can show the tiny
 * amount a shunt up the driveway actually costs.
 */
function consumptionHint(drive: DriveDetailDto): string | null {
  // Nobody read the battery during it: unknown, not too short.
  if (drive.reconstructed) return "not measured";
  if (drive.energyUsedKwh == null) return drive.consumptionKwhPer100km == null ? "too short to rate" : null;
  const digits = drive.consumptionKwhPer100km == null ? 2 : 1;
  const used = `${number(drive.energyUsedKwh, digits)} kWh used`;
  return drive.consumptionKwhPer100km == null ? `${used}, too short to rate` : used;
}

/**
 * The two ends of a drive that could still become geo-fences: each with a spot to
 * put the pin on and not already inside one. The label rides along as the name
 * the form opens with — it is the address the endpoint already goes by.
 */
function geofenceOffers(drive: DriveDetailDto) {
  const offers = [
    {
      key: "start",
      where: "start",
      lat: drive.startLatitude,
      lon: drive.startLongitude,
      fence: drive.startGeofenceId,
      label: drive.startLabel,
    },
    {
      key: "end",
      where: "destination",
      lat: drive.endLatitude,
      lon: drive.endLongitude,
      fence: drive.endGeofenceId,
      label: drive.endLabel,
    },
  ];
  return offers
    .filter((o) => o.fence == null)
    .flatMap((o) => {
      const href = newPlaceHref({ latitude: o.lat, longitude: o.lon, name: o.label });
      return href ? [{ key: o.key, where: o.where, label: o.label, href }] : [];
    });
}

const X_AXES = [
  { value: "time", label: "Time" },
  { value: "distance", label: "Distance" },
] as const;

/** The second row of tiles, in the skeleton and the loaded page alike. */
const EXTREME_TILE_LABELS = ["Max speed", "Max power", "Ø outside temperature", "Ø inside temperature"] as const;

export function DriveDetailPage() {
  const { id } = useParams();
  const units = useSettings();
  const drive = useQuery({
    queryKey: ["drive", id],
    queryFn: () => api<DriveDetailDto>(`/api/v1/drives/${id}`),
    enabled: Boolean(id),
  });
  // How the telemetry chart was last set up — on any drive; it is a way of
  // reading, not a fact about this one — restored once at mount.
  const [chart, setChart] = useState(() => readDriveChart() ?? DEFAULT_DRIVE_CHART);
  // The map fills this with its cursor setter; chart hovers call straight into it.
  const routeCursor = useRef<RouteCursorHandle | null>(null);
  // And the chart fills this one, so a hover on the route shows on the chart too.
  const chartHighlight = useRef<ChartHighlightHandle | null>(null);
  const updateChart = (next: DriveChartPrefs) => {
    saveDriveChart(next);
    setChart(next);
  };
  // One pass through the canonical list both flips the key and keeps the stored
  // set in canonical order, so which series holds which axis never depends on
  // the order things were clicked in.
  const toggleSeries = (key: DriveChartSeriesKey) =>
    updateChart({
      ...chart,
      series: DRIVE_CHART_SERIES.filter((k) => (k === key ? !chart.series.includes(k) : chart.series.includes(k))),
    });

  if (drive.isLoading) {
    /*
      The loaded page's own frame: back link, tile labels, the map card, and the
      full-width chart card, each at its final size. Only the words and lines are
      still to come, so nothing moves when they do.
    */
    return (
      <div className="space-y-6">
        <div>
          <Link
            to="/drives"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-4" /> Drives
          </Link>
          <Skeleton className="mt-1.5 h-7 w-72 max-w-full" />
          <Skeleton className="mt-1.5 h-4 w-48" />
        </div>
        <StatTiles
          stats={[
            { label: "Distance", value: "–" },
            { label: "Duration", value: "–" },
            { label: "Consumption", value: "–", hint: null },
            { label: "Battery", value: "–", hint: null },
            ...EXTREME_TILE_LABELS.map((label) => ({ label, value: "–", hint: null })),
          ]}
        />
        <Card className="overflow-hidden">
          <Skeleton className="h-72 w-full rounded-none" />
        </Card>
        {/* Header row, chip row and a 320px panel come to 462px on one line of
            chips — the desktop shape; narrow screens wrap chips and run taller. */}
        <Skeleton className="h-[462px] rounded-xl" />
      </div>
    );
  }
  if (drive.isError || !drive.data) {
    return <p className="text-sm text-destructive">Drive not found.</p>;
  }

  const d = drive.data;
  const offers = geofenceOffers(d);
  const mapPoints = d.reconstructed ? endpoints(d) : d.positions;
  // How much of the way the car reported a position along. Some makes report one
  // only every few minutes, or only where the drive started and ended.
  const located = d.positions.filter(
    (p): p is typeof p & { latitude: number; longitude: number } => p.latitude != null && p.longitude != null,
  );
  const coverage = d.reconstructed ? "none" : routeCoverage(trackStretches(located));

  // Convert once for the charts so the axes match the user's units.
  const toDistance = (km: number | null) => (km == null ? null : Math.round(u.distanceValue(km, units) * 10) / 10);
  const toTemp = (c: number | null) =>
    c == null ? null : units.unitOfTemperature === "F" ? Math.round(((c * 9) / 5 + 32) * 10) / 10 : c;

  const chartData = d.positions.map((p) => ({
    at: p.at,
    // Unrounded, unlike the y-values: this is an x-coordinate, and rounding to a
    // tenth would stack a town's worth of samples onto one vertical line.
    distance:
      p.odometerKm != null && d.startKm != null ? u.distanceValue(Math.max(0, p.odometerKm - d.startKm), units) : null,
    speed: toDistance(p.speedKmh),
    power: p.powerKw,
    battery: p.batteryLevel,
    range: toDistance(p.rangeKm),
    outside: toTemp(p.outsideTemp),
    inside: toTemp(p.insideTemp),
    elevation: p.elevation,
  }));

  // Chart rows and positions align by index against time, but not against
  // distance — rows without an odometer are filtered out there — so a hovered row
  // finds its position by timestamp instead.
  const positionIndexByAt = new Map(d.positions.map((p, index) => [p.at, index]));
  const hoverPosition = (row: Record<string, number | null> | null) =>
    routeCursor.current?.(row?.at != null ? (positionIndexByAt.get(row.at) ?? null) : null);

  const formatTime = (value: number) => formatDate(value, "time", units.timezone);
  const speedUnit = units.unitOfLength === "mi" ? "mph" : "km/h";
  const hasElevation = d.positions.some((p) => p.elevation != null);

  const seriesDefs: Record<DriveChartSeriesKey, { label: string; color: string; unit: string }> = {
    speed: { label: "Speed", color: CHART_COLORS.blue, unit: speedUnit },
    power: { label: "Power", color: CHART_COLORS.amber, unit: "kW" },
    battery: { label: "Battery", color: CHART_COLORS.green, unit: "%" },
    range: { label: "Range", color: CHART_COLORS.teal, unit: units.unitOfLength },
    elevation: { label: "Elevation", color: CHART_COLORS.bronze, unit: "m" },
    outside: { label: "Outside", color: CHART_COLORS.violet, unit: `°${units.unitOfTemperature}` },
    inside: { label: "Inside", color: CHART_COLORS.red, unit: `°${units.unitOfTemperature}` },
  };
  // A drive without elevation samples (imported history) drops the chip rather
  // than offering a line that would never draw.
  const offered = DRIVE_CHART_SERIES.filter((key) => key !== "elevation" || hasElevation);
  const active = chart.series.filter((key) => offered.includes(key));

  /**
   * The axis shape follows how many series are on, per §3.8's composite rule:
   * alone → the left axis, in the line's color; a pair → left and right, each
   * colored; more → every line on its own full-height scale and no axes at all,
   * the figures staying in the tooltip.
   */
  const compositeSeries: Series[] = active.map((key, index) => ({
    key,
    ...seriesDefs[key],
    axis: active.length === 2 && index === 1 ? ("right" as const) : ("left" as const),
    ownScale: active.length > 2,
  }));

  /*
    Both x-modes get explicit bounds so the axis is proportional — against the
    odometer especially, where a traffic jam packs many samples into a few metres
    and a categorical axis would stretch the jam to look like most of the trip.
  */
  const spanOf = (values: number[]): [number, number] | undefined =>
    values.length >= 2 ? [values[0]!, values[values.length - 1]!] : undefined;
  const byDistance = chartData.filter((p) => p.distance != null);
  const xRows = chart.xAxis === "time" ? chartData : byDistance;
  const xDomain =
    chart.xAxis === "time" ? spanOf(chartData.map((p) => p.at)) : spanOf(byDistance.map((p) => p.distance!));
  const xFormatter =
    chart.xAxis === "time" ? formatTime : (value: number) => `${number(value, 1)} ${units.unitOfLength}`;

  // A camera pass belongs to the sample nearest its interpolated time, so the
  // route popup can carry it alongside that sample's own readings.
  const cameraByIndex = new Map<number, CameraPassDto[]>();
  for (const pass of d.cameraPasses) {
    let best = -1;
    let bestDelta = Infinity;
    d.positions.forEach((pos, i) => {
      const delta = Math.abs(pos.at - pass.at);
      if (delta < bestDelta) {
        bestDelta = delta;
        best = i;
      }
    });
    if (best >= 0) cameraByIndex.set(best, [...(cameraByIndex.get(best) ?? []), pass]);
  }

  // Hovering the route shows the chart's own popup for that sample. Positions and
  // time rows share an index; the label is the chart's x-axis reading where the
  // sample has one, and its time where it does not (no odometer that moment).
  const routePopup =
    d.reconstructed || active.length === 0
      ? undefined
      : (index: number) => {
          const row = chartData[index];
          if (!row) return null;
          const x = chart.xAxis === "time" ? row.at : row.distance;
          // A camera pass at this sample rides in the same popup as one more
          // row — name left, speed/limit right — instead of a second box.
          const passes = cameraByIndex.get(index) ?? [];
          const series = [
            ...compositeSeries,
            ...passes.map((pass, i) => ({
              key: `camera-${i}`,
              label: pass.name,
              color: pass.exceeded ? "#dc2626" : "#6b7280",
            })),
          ];
          const popupRow: Record<string, string | number | null> = { ...row };
          passes.forEach((pass, i) => {
            popupRow[`camera-${i}`] =
              `${u.speed(pass.speedKmh, units)}` + (pass.limitKmh != null ? ` / ${u.speed(pass.limitKmh, units)}` : "");
          });
          return (
            <SeriesTooltip series={series} row={popupRow} label={x != null ? xFormatter(x) : formatTime(row.at)} />
          );
        };

  // Extremes for the tiles. Max speed and max power come off the drive row, which
  // saw every sample; the rest are read from the (down-sampled) chart positions.
  const samples = (read: (p: (typeof d.positions)[number]) => number | null) =>
    d.positions.map(read).filter((value): value is number => value != null);
  // "17.4 – 17.4 °C" under a 17.4 °C average says nothing; a hint that is the
  // whole range only earns its line when the drive visibly spanned one — compared
  // as displayed, since two readings a hundredth apart print as the same figure.
  const tempSpan = (values: number[]) => {
    if (values.length === 0) return null;
    const low = number(toTemp(Math.min(...values))!, 1);
    const high = Math.max(...values);
    return low === number(toTemp(high)!, 1) ? null : `${low} – ${u.temperature(high, units)}`;
  };
  const powers = samples((p) => p.powerKw);
  const powerMin = powers.length > 0 ? Math.min(...powers) : null;
  const avgSpeedKmh =
    d.distanceKm != null && d.durationMin != null && d.durationMin > 0 ? (d.distanceKm / d.durationMin) * 60 : null;

  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <Link
            to="/drives"
            className="inline-flex items-center gap-1 text-sm text-muted-foreground transition-colors hover:text-foreground"
          >
            <ArrowLeft className="size-4" /> Drives
          </Link>
          <h1 className="mt-1.5 font-display text-[1.75rem] font-semibold leading-tight tracking-[-0.02em] text-balance sm:text-3xl">
            <PlacePair
              startLabel={d.startLabel}
              startRegion={d.startRegion}
              endLabel={d.endLabel}
              endRegion={d.endRegion}
              startFallback="Drive"
              endFallback="?"
            />
          </h1>
          <p className="text-sm text-muted-foreground">
            {eventDateline(d, units.timezone)}
            {d.reconstructed && (
              <>
                {" "}
                <ReconstructedBadge kind="drive" />
              </>
            )}
          </p>
          {d.reconstructed ? (
            <p className="mt-2 max-w-prose text-sm text-muted-foreground">
              Nobody saw this drive. The odometer moved {u.distance(d.distanceKm, units, 1)} while EVBook could not read
              the car — asleep, offline, signed out, or the server down — so when it left, when it arrived and the route
              between are unknown. The map joins the two places it was read at.
            </p>
          ) : (
            d.originReconstructed && (
              <p className="mt-2 max-w-prose text-sm text-muted-foreground">
                The car was already on its way when EVBook first read it, so the drive starts where it was parked and
                the first stretch is drawn straight.
              </p>
            )
          )}
        </div>
        {/* Two points and nothing between is not a track worth downloading; one point is not a track at all. */}
        {coverage !== "none" && located.length >= 2 && (
          <a
            href={`/api/v1/drives/${d.id}/gpx`}
            className="inline-flex h-9 items-center gap-2 rounded-md border bg-card px-4 text-sm font-medium shadow-card transition-colors hover:border-input hover:bg-muted/60 [&_svg]:size-4"
          >
            <Download /> GPX
          </a>
        )}
      </div>

      <StatTiles
        stats={[
          { label: "Distance", value: u.distance(d.distanceKm, units, 1) },
          { label: "Duration", value: eventDuration(d, u.duration) },
          {
            label: "Consumption",
            value: d.consumptionKwhPer100km != null ? u.consumption(d.consumptionKwhPer100km, units) : "–",
            hint: consumptionHint(d),
          },
          {
            label: "Battery",
            value:
              d.startBatteryLevel != null && d.endBatteryLevel != null
                ? `${d.startBatteryLevel} → ${d.endBatteryLevel}%`
                : "–",
            hint:
              d.startRangeKm != null && d.endRangeKm != null
                ? `${u.distance(d.startRangeKm - d.endRangeKm, units, 1)} of range`
                : null,
          },
          {
            label: "Max speed",
            value: u.speed(d.speedMaxKmh, units),
            hint: avgSpeedKmh != null ? `Ø ${u.speed(avgSpeedKmh, units)}` : null,
          },
          {
            label: "Max power",
            value: u.power(d.powerMaxKw),
            // The other end of the pedal: the deepest regen the samples caught.
            hint: powerMin != null ? (powerMin < 0 ? `${u.power(powerMin)} regen` : `min ${u.power(powerMin)}`) : null,
          },
          {
            label: "Ø outside temperature",
            value: u.temperature(d.outsideTempAvg, units),
            hint: tempSpan(samples((p) => p.outsideTemp)),
          },
          {
            label: "Ø inside temperature",
            value: u.temperature(d.insideTempAvg, units),
            hint: tempSpan(samples((p) => p.insideTemp)),
          },
        ]}
      />

      <Card className="overflow-hidden">
        <RouteMap
          points={mapPoints}
          className="h-72 w-full"
          cursorRef={routeCursor}
          speedScale={units.unitOfLength}
          popup={routePopup}
          onHover={(index) => chartHighlight.current?.(index == null ? null : (chartData[index] ?? null))}
          cameraPasses={d.cameraPasses.map((p) => ({
            latitude: p.latitude,
            longitude: p.longitude,
            exceeded: p.exceeded,
          }))}
        />
        {/* A reconstructed drive says the same above, in its own words. */}
        {!d.reconstructed && coverage !== "full" && (
          <p className="flex items-center gap-2 px-4 pt-3 text-xs text-muted-foreground last:pb-3">
            <span aria-hidden className="w-5 shrink-0 border-t-2 border-dashed border-current" />
            {coverage === "none"
              ? "The car reported where this drive started and where it ended, not the way between. The dashed line only joins the two."
              : "Dashed stretches are where the car reported no position for minutes at a time. They are drawn straight, not along the roads taken."}
          </p>
        )}
        {offers.length > 0 && (
          <div className="flex flex-wrap gap-2 p-4">
            {offers.map((offer) => (
              <Link
                key={offer.key}
                to={offer.href}
                title={`Add a geo-fence where this drive's ${offer.where} is`}
                className="inline-flex items-center gap-1.5 rounded-md border border-dashed px-3 py-1.5 text-xs transition-colors hover:bg-accent [&_svg]:size-3.5"
              >
                <Plus />
                Geo-fence at {offer.where}
                {offer.label && <span className="text-muted-foreground">{`·\u00A0${offer.label}`}</span>}
              </Link>
            ))}
          </div>
        )}
      </Card>

      {d.cameraPasses.length > 0 && (
        <Card>
          <CardHeader>
            <CardTitle className="text-base">
              Speed cameras · {d.cameraPasses.length} passed
              {d.cameraPasses.some((p) => p.exceeded) &&
                ` · ${d.cameraPasses.filter((p) => p.exceeded).length} over the limit`}
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-2">
            {d.cameraPasses.map((p) => (
              <div key={`${p.cameraId}-${p.at}`} className="flex items-baseline justify-between gap-3 text-sm">
                <span>
                  <span className="tabular-nums">{formatTime(p.at)}</span> {p.name}
                  {p.city && <span className="text-muted-foreground"> · {p.city}</span>}
                </span>
                <span className={cn("shrink-0 tabular-nums", p.exceeded && "font-medium text-red-600")}>
                  {u.speed(p.speedKmh, units)}
                  {p.limitKmh != null ? ` / ${u.speed(p.limitKmh, units)}` : ""}
                </span>
              </div>
            ))}
            <p className="pt-1 text-xs text-muted-foreground">
              Camera locations: CyNAP (CC BY 4.0), OpenStreetMap contributors (ODbL). Speed at a camera is interpolated
              from 2.5 s samples. “Over” means past the Cyprus police tolerance (urban 10% + 2 km/h, interurban 20%),
              not just past the posted limit.
            </p>
          </CardContent>
        </Card>
      )}

      {!d.reconstructed && (
        <Card>
          <CardHeader className="flex-row items-center justify-between space-y-0">
            <CardTitle className="text-base">Telemetry</CardTitle>
            <Segmented
              label="Telemetry against"
              className="gap-0"
              value={chart.xAxis}
              options={X_AXES}
              onChange={(xAxis) => updateChart({ ...chart, xAxis })}
            />
          </CardHeader>
          <CardContent className="space-y-3">
            <div className="flex flex-wrap gap-1.5">
              {offered.map((key) => {
                const def = seriesDefs[key];
                const on = active.includes(key);
                return (
                  <button
                    key={key}
                    type="button"
                    aria-pressed={on}
                    onClick={() => toggleSeries(key)}
                    className={cn(
                      "inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-xs font-medium transition-colors",
                      // The dot wears the series color; the words stay in text ink.
                      on ? "text-foreground" : "border-input text-muted-foreground hover:text-foreground",
                    )}
                    style={on ? { borderColor: def.color, backgroundColor: `${def.color}1a` } : undefined}
                  >
                    <span
                      aria-hidden
                      className="size-2 rounded-full"
                      style={{ backgroundColor: on ? def.color : "var(--border)" }}
                    />
                    {def.label}
                  </button>
                );
              })}
            </div>
            {active.length > 0 ? (
              <SeriesChart
                data={xRows}
                series={compositeSeries}
                xKey={chart.xAxis === "time" ? "at" : "distance"}
                xFormatter={xFormatter}
                xDomain={xDomain}
                {...(chart.xAxis === "time" ? {} : { xUnit: ` ${units.unitOfLength}` })}
                coloredAxes
                height={320}
                onHover={hoverPosition}
                highlightRef={chartHighlight}
              />
            ) : (
              <p className="flex h-80 items-center justify-center text-sm text-muted-foreground">
                Everything is switched off — pick a parameter above.
              </p>
            )}
          </CardContent>
        </Card>
      )}

      <SameRoute key={d.id} driveId={d.id} />
    </div>
  );
}

/** The two readings a reconstructed drive lies between, as the map's whole track. */
function endpoints(d: DriveDetailDto): DriveDetailDto["positions"] {
  const point = (at: number, latitude: number | null, longitude: number | null) => ({
    at,
    latitude,
    longitude,
    speedKmh: null,
    powerKw: null,
    batteryLevel: null,
    usableBatteryLevel: null,
    odometerKm: null,
    outsideTemp: null,
    insideTemp: null,
    elevation: null,
    rangeKm: null,
  });
  return [
    point(d.startAt, d.startLatitude, d.startLongitude),
    point(d.endAt ?? d.startAt, d.endLatitude, d.endLongitude),
  ].filter((p) => p.latitude != null && p.longitude != null);
}
