import { useState, type ReactNode } from "react";
import { ChevronDown } from "lucide-react";
import type { PeerFigureDto, PeerPointDto } from "@shared/api-types";
import { difference, signed, signedPercent, standing, verdict, type Better, type Scale } from "@/lib/peers";
import { DEFAULT_PEER_CHART, readPeerChart, savePeerChart, type PeerChartKind } from "@/lib/peerChartStore";
import { cn } from "@/lib/utils";
import { PeerChart } from "@/components/PeerChart";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Segmented } from "@/components/ui/segmented";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/**
 * The comparison under a drive or a charge: this one's figures beside the
 * average of the others along the same route or at the same place, and — only
 * when asked for — the others themselves, to read down by eye. The pieces here
 * are shared; SameRoute.tsx and SamePlace.tsx say which figures and columns.
 */

/** One figure the comparison shows, and how to read it. */
export interface FigureSpec<K extends string> {
  key: K;
  label: string;
  /** The figure as the rest of the page prints it. */
  format: (value: number) => string;
  /** A difference's size in the figure's units; needed for an interval figure. */
  formatGap?: (magnitude: number) => string;
  better: Better;
  scale: Scale;
  /** For an interval figure: a gap smaller than this is "about the same". */
  same?: number;
  /** What the two ends of its ranking are called: "shortest", "longest". */
  low: string;
  high: string;
}

const PEER_CHART_OPTIONS = [
  { value: "spread", label: "Spread", title: "Every one as a dot, from the lowest to the highest" },
  { value: "time", label: "Over time", title: "One after the other, from the oldest to the newest" },
] as const;

/**
 * How the comparison's figures are drawn, as last chosen on any drive or
 * charge: restored once at mount, and saved with every change.
 */
export function usePeerChart(): [PeerChartKind, (kind: PeerChartKind) => void] {
  const [kind, setKind] = useState(() => readPeerChart() ?? DEFAULT_PEER_CHART);
  return [
    kind,
    (next) => {
      savePeerChart(next);
      setKind(next);
    },
  ];
}

/** The switch between the two drawings, for the card's top right corner. Gone where the drawings are. */
export function PeerChartSwitch({
  value,
  onChange,
}: {
  value: PeerChartKind;
  onChange: (kind: PeerChartKind) => void;
}) {
  return (
    <Segmented
      label="Draw each figure as"
      className="hidden gap-0 md:inline-flex"
      value={value}
      options={PEER_CHART_OPTIONS}
      onChange={onChange}
    />
  );
}

/** The figures, one row each: this one, the others' average, how far apart, and all of them drawn. */
export function PeerFigures<K extends string>({
  specs,
  figures,
  peers,
  self,
  chart,
  thisLabel,
  hrefFor,
}: {
  specs: FigureSpec<K>[];
  figures: Record<K, PeerFigureDto>;
  /** The others one by one, and this event's id and start, for the drawing. */
  peers: PeerPointDto<K>[];
  self: { id: number; at: number | null };
  chart: PeerChartKind;
  thisLabel: string;
  /** The page of one of the others, which a click on its dot opens. */
  hrefFor: (id: number) => string;
}) {
  // A figure neither side has is a row of dashes; leave it out.
  const shown = specs.filter((spec) => figures[spec.key].value != null || figures[spec.key].average != null);
  const own = {} as Record<K, number | null>;
  for (const spec of specs) own[spec.key] = figures[spec.key].value;
  return (
    <Table label="This one against the others' average">
      <TableHeader>
        <TableRow>
          {/* On a phone the figure's name and the average fold into this one's cell: two
              columns, so the difference has the room to be read. */}
          <TableHead className="hidden sm:table-cell first:pl-0">Figure</TableHead>
          <TableHead className="pl-0 sm:pl-3 sm:text-right">{thisLabel}</TableHead>
          <TableHead className="hidden text-right sm:table-cell">Average</TableHead>
          <TableHead>Difference</TableHead>
          <TableHead className="hidden md:table-cell last:pr-0">
            <span className="sr-only">
              {chart === "spread"
                ? "Where it falls between the lowest and the highest"
                : "How it went, oldest to newest"}
            </span>
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {shown.map((spec) => {
          const figure = figures[spec.key];
          const gap = difference(figure.value, figure.average, spec.scale);
          const call = verdict(gap, spec.better, spec.same);
          const gapText =
            gap == null
              ? null
              : gap.kind === "relative"
                ? signedPercent(gap.value)
                : signed(gap.value, spec.formatGap ?? spec.format);
          const rank = standing(figure, spec);
          return (
            <TableRow key={spec.key} className="hover:bg-transparent">
              <TableCell className="hidden text-muted-foreground sm:table-cell first:pl-0">{spec.label}</TableCell>
              <TableCell className="pl-0 font-medium tabular-nums sm:pl-3 sm:text-right">
                <span className="block text-xs font-normal text-muted-foreground sm:hidden">{spec.label}</span>
                {figure.value != null ? spec.format(figure.value) : "–"}
                {figure.average != null && (
                  <span className="block text-xs font-normal text-muted-foreground sm:hidden">
                    avg {spec.format(figure.average)}
                  </span>
                )}
              </TableCell>
              <TableCell className="hidden text-right tabular-nums text-muted-foreground sm:table-cell">
                {figure.average != null ? spec.format(figure.average) : "–"}
              </TableCell>
              <TableCell className="whitespace-normal">
                {gapText != null ? (
                  <span
                    className="inline-flex items-center gap-1.5 whitespace-nowrap tabular-nums"
                    title={
                      call === "better"
                        ? "Better than the average"
                        : call === "worse"
                          ? "Worse than the average"
                          : undefined
                    }
                  >
                    <span
                      aria-hidden
                      className={cn(
                        "size-2 rounded-full",
                        call === "better" ? "bg-success" : call === "worse" ? "bg-warning" : "bg-border",
                      )}
                    />
                    {call === "same" ? "about the same" : gapText}
                  </span>
                ) : (
                  <span className="text-muted-foreground">–</span>
                )}
                {rank && <span className="block text-xs text-muted-foreground">{rank}</span>}
              </TableCell>
              <TableCell className="hidden w-0 md:table-cell last:pr-0">
                <PeerChart
                  kind={chart}
                  spec={spec}
                  specs={specs}
                  figure={figure}
                  call={call}
                  peers={peers}
                  self={self}
                  own={own}
                  thisLabel={thisLabel}
                  hrefFor={hrefFor}
                />
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}

/** The card the comparison sits in, while it loads and once it has. */
export function PeerCard({
  title,
  description,
  action,
  loading,
  failed,
  children,
}: {
  title: string;
  description?: ReactNode;
  /** A control for the card's top right corner, beside the title. */
  action?: ReactNode;
  loading: boolean;
  failed: boolean;
  children?: ReactNode;
}) {
  return (
    <Card>
      <CardHeader>
        {/* The control is taller than the title; the negative margin keeps the header the height it has without one. */}
        <div className="flex items-center justify-between gap-3">
          <CardTitle className="text-base">{title}</CardTitle>
          {action && <div className="-my-1.5">{action}</div>}
        </div>
        {loading ? (
          <Skeleton className="h-4 w-80 max-w-full" />
        ) : failed ? (
          // Not "nothing to compare": that is a claim about the data, made from a failure to fetch it.
          <CardDescription>Could not load the comparison.</CardDescription>
        ) : (
          description && <CardDescription>{description}</CardDescription>
        )}
      </CardHeader>
      {loading ? (
        <CardContent>
          <Skeleton className="h-48" />
        </CardContent>
      ) : (
        !failed && children
      )}
    </Card>
  );
}

/**
 * The others as a table, behind a toggle: it is fetched the first time it is
 * opened and not before, since most visits never ask for it.
 */
export function PeerListToggle({
  label,
  open,
  onToggle,
  children,
}: {
  label: string;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <div className="border-t">
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        className="flex w-full items-center justify-between gap-3 px-6 py-4 text-left text-sm font-medium transition-colors hover:bg-muted/40"
      >
        {label}
        <ChevronDown className={cn("size-4 shrink-0 transition-transform", open && "rotate-180")} />
      </button>
      {open && children}
    </div>
  );
}

/** A column of the others' table that can be sorted on. */
export interface SortColumn<Row> {
  key: string;
  value: (row: Row) => number | null;
}

/**
 * Sorting the few dozen rows the table holds, in the browser: they are all
 * already here, and asking the server again for the same rows in another order
 * would be a round trip for nothing. Unknown figures go last either way.
 */
export function useSorted<Row>(rows: Row[], columns: SortColumn<Row>[], initial: string) {
  const [sort, setSort] = useState<{ key: string; dir: "asc" | "desc" }>({ key: initial, dir: "desc" });
  const column = columns.find((c) => c.key === sort.key) ?? columns[0]!;
  const sorted = [...rows].sort((a, b) => {
    const x = column.value(a);
    const y = column.value(b);
    if (x == null || y == null) return x == null ? (y == null ? 0 : 1) : -1;
    return sort.dir === "asc" ? x - y : y - x;
  });
  const header = (key: string, label: string, align: "left" | "right" = "right") => {
    const active = sort.key === key;
    return (
      <button
        type="button"
        onClick={() => setSort((s) => ({ key, dir: s.key === key && s.dir === "desc" ? "asc" : "desc" }))}
        className={cn(
          "inline-flex items-center gap-1 transition-colors hover:text-foreground",
          active && "font-medium text-foreground",
          align === "right" && "flex-row-reverse",
        )}
      >
        {label}
        <span aria-hidden className={cn("text-[10px]", !active && "opacity-0")}>
          {sort.dir === "desc" ? "▼" : "▲"}
        </span>
      </button>
    );
  };
  return { sorted, header };
}

/** Under the table: how many it shows, when the cap left some out. */
export function CapNote({ shown, total, noun }: { shown: number; total: number; noun: string }) {
  if (total <= shown) return null;
  return (
    <p className="px-6 pb-4 pt-3 text-xs text-muted-foreground">
      The {shown} most recent of {total} {noun}.
    </p>
  );
}
