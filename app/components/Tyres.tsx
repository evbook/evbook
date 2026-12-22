import { useState } from "react";
import { AlertTriangle, ChevronDown, CircleCheck, CircleHelp, CircleOff } from "lucide-react";
import type { GlobalSettingsDto, TyrePressureDto, TyreRange, TyreStateDto } from "@shared/api-types";
import { TYRE_LABELS, TYRE_STATUS_LABELS, TYRE_THRESHOLDS, needsAttention, type TyreStatus } from "@shared/tyres";
import * as u from "@/lib/units";

import { CHART_COLORS, SeriesChart, type Series } from "@/components/SeriesChart";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { TyreCar } from "@/components/TyreCar";
import { InfoTip } from "@/components/InfoTip";
import { cn } from "@/lib/utils";
import { formatDate } from "@/lib/datetime";

const TONE: Record<TyreStatus, string> = {
  ok: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-300",
  low: "bg-warning/15 text-amber-700 dark:text-amber-300",
  high: "bg-warning/15 text-amber-700 dark:text-amber-300",
  "very-low": "bg-destructive/12 text-destructive",
  fault: "bg-destructive/12 text-destructive",
  unknown: "bg-foreground/[0.045] text-muted-foreground dark:bg-foreground/[0.07]",
};

function StatusIcon({ status }: { status: TyreStatus }) {
  if (status === "ok") return <CircleCheck aria-hidden="true" />;
  if (status === "unknown") return <CircleHelp aria-hidden="true" />;
  if (status === "fault") return <CircleOff aria-hidden="true" />;
  return <AlertTriangle aria-hidden="true" />;
}

const pct = (fraction: number) => `${Math.round(Math.abs(1 - fraction) * 100)} %`;

/** How the statuses are decided, in the reader's words. Mirrors `shared/tyres.ts`. */
function TyreThresholdsTip() {
  return (
    <InfoTip label="How tyre status is decided">
      <p>
        The car's own warnings come first: a soft TPMS warning is <em>low</em>, a hard one <em>very low</em>. On top of
        that, each tyre is compared with the pressure the car recommends for its axle: more than{" "}
        {pct(TYRE_THRESHOLDS.lowBelow)} under is low, more than {pct(TYRE_THRESHOLDS.veryLowBelow)} under is very low,
        and more than {pct(TYRE_THRESHOLDS.highAbove)} over is high (a warm tyre reads about 10 % up).
      </p>
      <p>
        A tyre the car stopped reporting while the others answered is a sensor fault. A tyre with no reading is shown as
        not reported — never as fine.
      </p>
    </InfoTip>
  );
}

function Wheel({ tyre, units }: { tyre: TyreStateDto; units: GlobalSettingsDto }) {
  return (
    <div
      data-testid={`tyre-${tyre.corner}`}
      data-status={tyre.status}
      className={cn(
        "flex min-w-0 flex-col gap-1 rounded-xl border bg-card p-3",
        needsAttention(tyre.status) && "border-amber-500/40",
        (tyre.status === "very-low" || tyre.status === "fault") && "border-destructive/40",
      )}
    >
      <span className="text-xs text-muted-foreground">{TYRE_LABELS[tyre.corner]}</span>
      <span className="text-lg font-semibold tabular-nums leading-tight">
        {tyre.pressureBar == null ? "–" : u.tyrePressure(tyre.pressureBar, units)}
      </span>
      <span className="text-xs text-muted-foreground tabular-nums">
        {tyre.recommendedBar == null
          ? "No recommendation reported"
          : `Recommended ${u.tyrePressure(tyre.recommendedBar, units)}`}
      </span>
      <span
        className={cn(
          "mt-1 inline-flex w-fit items-center gap-1 rounded-full px-2 py-0.5 text-xs font-medium [&_svg]:size-3.5",
          TONE[tyre.status],
        )}
      >
        <StatusIcon status={tyre.status} />
        {TYRE_STATUS_LABELS[tyre.status]}
      </span>
    </div>
  );
}

/**
 * The four tyres where they sit on the car: front pair on top, rear pair
 * below, the car itself between them (`TyreCar`). Each shows its pressure against its axle's
 * recommendation and the status `shared/tyres.ts` gives it.
 */
export function TyreTile({
  data,
  loading,
  units,
}: {
  data: TyrePressureDto | undefined;
  loading: boolean;
  units: GlobalSettingsDto;
}) {
  const tyres = data?.current.tyres;
  const byCorner = (corner: TyreStateDto["corner"]) => tyres?.find((t) => t.corner === corner);
  const cell = (corner: TyreStateDto["corner"]) => {
    const tyre = byCorner(corner);
    return loading || !tyre ? <Skeleton className="h-[108px] rounded-xl" /> : <Wheel tyre={tyre} units={units} />;
  };

  const status = (corner: TyreStateDto["corner"]) => byCorner(corner)?.status ?? "unknown";

  return (
    <Card data-testid="tyre-tile">
      <CardHeader>
        <div className="flex items-center gap-1.5">
          <CardTitle className="text-base">Tyres</CardTitle>
          <TyreThresholdsTip />
        </div>
        <CardDescription>
          {data?.current.at != null
            ? `As the car last reported them, ${formatDate(data.current.at, "dateTime", units.timezone)}. Read only while the car is awake anyway — never woken for it.`
            : loading
              ? " "
              : "No tyre reading yet. Pressures are read whenever the car is awake — it is never woken for them."}
        </CardDescription>
      </CardHeader>
      <CardContent>
        <div className="mx-auto grid max-w-3xl grid-cols-2 gap-x-3 sm:grid-cols-[11rem_minmax(0,1fr)_11rem] sm:gap-x-0 sm:gap-y-3 [&>*]:self-center">
          {cell("fl")}
          <TyreCar
            statuses={{ fl: status("fl"), fr: status("fr"), rl: status("rl"), rr: status("rr") }}
            className="order-1 col-span-2 sm:order-none sm:col-span-1 sm:row-span-2"
          />
          {cell("fr")}
          <div className="order-2 sm:order-none">{cell("rl")}</div>
          <div className="order-2 sm:order-none">{cell("rr")}</div>
        </div>
      </CardContent>
    </Card>
  );
}

const RANGES: readonly { value: TyreRange; label: string }[] = [
  { value: "7d", label: "7 days" },
  { value: "30d", label: "30 days" },
  { value: "12m", label: "12 months" },
];

/** Clear of the green, amber and red the tile above uses for a tyre's status. */
const TYRE_LINES = [
  { key: "fl", color: CHART_COLORS.blue },
  { key: "fr", color: CHART_COLORS.violet },
  { key: "rl", color: CHART_COLORS.teal },
  { key: "rr", color: CHART_COLORS.bronze },
] as const;

/**
 * The dashed lines to hold the tyres against: one when the car recommends the
 * same pressure all round, one per axle when it does not. The two are drawn
 * alike, so the legend tells them apart by their latest value.
 */
function recommendedSeries(points: Record<string, number | null>[], units: GlobalSettingsDto): Series[] {
  const line = (key: string, label: string): Series => ({
    key,
    label,
    color: "var(--muted-foreground)",
    unit: units.unitOfPressure,
    dashed: true,
  });
  const has = (key: string) => points.some((p) => p[key] != null);
  if (has("recommendedFront") && points.every((p) => p.recommendedFront === p.recommendedRear)) {
    return [line("recommendedFront", "Recommended")];
  }
  return [line("recommendedFront", "Recommended front"), line("recommendedRear", "Recommended rear")].filter((s) =>
    has(s.key),
  );
}

function TyreLegend({ series, points }: { series: Series[]; points: Record<string, number | null>[] }) {
  return (
    <ul
      aria-label="Lines on the chart"
      className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground tabular-nums"
    >
      {series.map((s) => {
        const latest = s.dashed ? points.flatMap((p) => p[s.key] ?? []).at(-1) : null;
        return (
          <li key={s.key} className="flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className={cn("w-4 border-t-2", s.dashed && "border-dashed")}
              style={{ borderColor: s.color }}
            />
            {s.label}
            {latest != null && ` ${latest} ${s.unit}`}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * Pressures over time, all four tyres on one chart, with the car's
 * recommendation dashed. The data comes in even buckets with
 * nulls where nothing was read, and the lines break there rather than drawing a
 * reading nobody took.
 */
export function TyreHistory({
  data,
  loading,
  range,
  onRange,
  units,
  defaultOpen,
}: {
  data: TyrePressureDto | undefined;
  loading: boolean;
  range: TyreRange;
  onRange: (range: TyreRange) => void;
  units: GlobalSettingsDto;
  defaultOpen: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const points = (data?.points ?? []).map((p) => ({
    at: p.at,
    fl: u.pressureValue(p.fl, units),
    fr: u.pressureValue(p.fr, units),
    rl: u.pressureValue(p.rl, units),
    rr: u.pressureValue(p.rr, units),
    recommendedFront: u.pressureValue(p.recommendedFront, units),
    recommendedRear: u.pressureValue(p.recommendedRear, units),
  }));
  const empty = points.every((p) => TYRE_LINES.every(({ key }) => p[key] == null));
  const series: Series[] = [
    ...TYRE_LINES.map(({ key, color }) => ({ key, label: TYRE_LABELS[key], color, unit: units.unitOfPressure })),
    ...recommendedSeries(points, units),
  ];
  const domain: [number, number] | undefined = data ? [data.from, data.to - data.bucketMs] : undefined;
  const format = (value: number) => formatDate(value, range === "12m" ? "monthYear" : "date", units.timezone);

  return (
    <Card data-testid="tyre-history">
      {/* Wraps so the range switch drops under the title on a narrow phone rather
          than pushing the page wider than the screen. */}
      <CardHeader className="flex-row flex-wrap items-center justify-between gap-3 space-y-0">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setOpen((was) => !was)}
          className="-m-1 flex items-center gap-1.5 rounded-md p-1 text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
        >
          <ChevronDown
            className={cn("size-4 text-muted-foreground transition-transform", !open && "-rotate-90")}
            aria-hidden="true"
          />
          <CardTitle className="text-base">Pressures over time</CardTitle>
        </button>
        {open && <Segmented label="Pressure history range" value={range} options={RANGES} onChange={onRange} />}
      </CardHeader>
      {open && (
        <CardContent className="space-y-4">
          {loading ? (
            <Skeleton className="h-[300px]" />
          ) : empty ? (
            <p className="py-8 text-center text-sm text-muted-foreground">
              No pressures read in this range — the car was not awake to report them.
            </p>
          ) : (
            <>
              <TyreLegend series={series} points={points} />
              <SeriesChart
                data={points}
                xKey="at"
                xDomain={domain}
                xFormatter={format}
                breakGaps
                height={280}
                series={series}
              />
            </>
          )}
          <p className="text-xs text-muted-foreground">
            Each point is the average of what was read in that{" "}
            {range === "7d" ? "six hours" : range === "30d" ? "day" : "week"}. A break in a line is a stretch with no
            reading — the car was asleep or offline.
          </p>
        </CardContent>
      )}
    </Card>
  );
}
