import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type PointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { useNavigate } from "react-router";
import type { PeerFigureDto, PeerPointDto } from "@shared/api-types";
import { chartPoints, nearestIndex, stripPositions, type ChartPoint } from "@/lib/peers";
import type { PeerChartKind } from "@/lib/peerChartStore";
import { cn } from "@/lib/utils";
import { DateTime } from "@/components/DateTime";
import { Badge } from "@/components/ui/badge";
import type { FigureSpec } from "@/components/Peers";

const pct = (fraction: number) => `${(fraction * 100).toFixed(1)}%`;

/**
 * One figure of the comparison, drawn: every event as a dot along the figure's
 * range ("spread"), or the figure from the oldest event to the newest
 * ("time"). Either way the pointer picks the nearest event and a popup says
 * which it was and what its figures were; a click opens it.
 *
 * Nothing at all without a spread to draw — fewer than two others, or all of
 * them equal — as `stripPositions` has it.
 */
export function PeerChart<K extends string>({
  kind,
  spec,
  specs,
  figure,
  call,
  peers,
  self,
  own,
  thisLabel,
  hrefFor,
}: {
  kind: PeerChartKind;
  /** The figure drawn, and all of the comparison's, for the popup. */
  spec: FigureSpec<K>;
  specs: FigureSpec<K>[];
  figure: PeerFigureDto;
  /** Whether this event's figure is good news, which colours its dot. */
  call: "better" | "worse" | "same" | null;
  peers: PeerPointDto<K>[];
  self: { id: number; at: number | null };
  /** This event's own figures, as the popup lists a peer's. */
  own: Record<K, number | null>;
  thisLabel: string;
  hrefFor: (id: number) => string;
}) {
  const navigate = useNavigate();
  const box = useRef<HTMLDivElement>(null);
  const plot = useRef<HTMLDivElement>(null);
  // A finger's tap shows the popup and leaves it up; only a mouse hovers, and only a mouse's click opens.
  const touched = useRef(false);
  const [hover, setHover] = useState<{ index: number; x: number; y: number } | null>(null);
  const shown = hover != null;

  useEffect(() => {
    if (!shown) return;
    // The popup is fixed to the viewport, so anything that moves the chart under it ends it.
    const clear = (event: Event) => {
      if (event.type === "pointerdown" && box.current?.contains(event.target as Node)) return;
      setHover(null);
    };
    window.addEventListener("scroll", clear, { passive: true, capture: true });
    window.addEventListener("resize", clear);
    document.addEventListener("pointerdown", clear);
    return () => {
      window.removeEventListener("scroll", clear, { capture: true });
      window.removeEventListener("resize", clear);
      document.removeEventListener("pointerdown", clear);
    };
  }, [shown]);

  const scale = stripPositions(figure);
  if (!scale) return null;

  const points = chartPoints(spec.key, peers, { ...self, value: figure.value });
  const along = (value: number) => Math.min(1, Math.max(0, (value - scale.low) / (scale.high - scale.low)));
  const last = points.length - 1;
  const xs = points.map((point, index) => (kind === "spread" ? along(point.value) : last > 0 ? index / last : 0.5));
  const ys = points.map((point) => (kind === "spread" ? 0.5 : 1 - along(point.value)));
  const active = hover && points[hover.index] ? hover : null;
  const target = active ? points[active.index]! : null;

  const point = (event: PointerEvent<HTMLDivElement>) => {
    touched.current = event.pointerType !== "mouse";
    const rect = plot.current?.getBoundingClientRect();
    if (!rect || rect.width === 0) return;
    const index = nearestIndex(xs, (event.clientX - rect.left) / rect.width);
    if (index < 0) return;
    setHover({ index, x: rect.left + xs[index]! * rect.width, y: rect.top + ys[index]! * rect.height });
  };
  const open = (event: MouseEvent) => {
    if (touched.current || !target || target.current) return;
    const to = hrefFor(target.id);
    if (event.metaKey || event.ctrlKey) window.open(to, "_blank", "noopener");
    else void navigate(to, { viewTransition: true });
  };

  const tone = call === "better" ? "bg-success" : call === "worse" ? "bg-warning" : "bg-foreground";
  const current = points.findIndex((p) => p.current);
  const record = target ? (target.current ? own : peers.find((peer) => peer.id === target.id)?.figures) : undefined;

  return (
    <div
      ref={box}
      role="img"
      aria-label={
        kind === "spread"
          ? `${spec.label}, from the lowest, ${spec.format(scale.low)}, to the highest, ${spec.format(scale.high)}`
          : `${spec.label}, from the oldest to the newest, between ${spec.format(scale.low)} and ${spec.format(scale.high)}`
      }
      className={cn("relative h-9 w-40 touch-pan-y select-none lg:w-60", target && !target.current && "cursor-pointer")}
      onPointerDown={point}
      onPointerMove={point}
      onPointerLeave={() => {
        if (!touched.current) setHover(null);
      }}
      onClick={open}
    >
      <div ref={plot} className="absolute inset-x-2 inset-y-2">
        {kind === "spread" ? (
          <Spread points={points} xs={xs} average={scale.average} />
        ) : (
          <Course xs={xs} ys={ys} average={scale.average} />
        )}
        {current >= 0 && <Mark x={xs[current]!} y={ys[current]!} className={cn("size-3 ring-2 ring-card", tone)} />}
        {active && target && (
          <>
            {kind === "time" && !target.current && (
              <Mark x={xs[active.index]!} y={ys[active.index]!} className="size-2 bg-brand" />
            )}
            <Mark x={xs[active.index]!} y={ys[active.index]!} className="size-4 border-2 border-foreground/70" />
          </>
        )}
      </div>
      {active && target && record && (
        <Popup x={active.x} y={active.y}>
          <EventDetails target={target} record={record} spec={spec} specs={specs} thisLabel={thisLabel} />
        </Popup>
      )}
    </div>
  );
}

/** A round mark centred on a point of the plot, both given as fractions of it. */
function Mark({ x, y, className }: { x: number; y: number; className: string }) {
  return (
    <span
      className={cn("absolute -translate-x-1/2 -translate-y-1/2 rounded-full", className)}
      style={{ left: pct(x), top: pct(y) }}
    />
  );
}

/**
 * Every other event as a dot on one line, lowest to highest. The dots are
 * see-through, so where several fall on the same spot the colour builds up:
 * the usual figure shows as the darkest stretch, a one-off as a faint dot.
 */
function Spread({ points, xs, average }: { points: ChartPoint[]; xs: number[]; average: number | null }) {
  return (
    <>
      <span className="absolute inset-x-0 top-1/2 h-1.5 -translate-y-1/2 rounded-full bg-muted" />
      {points.map(
        (p, index) => !p.current && <Mark key={p.id} x={xs[index]!} y={0.5} className="size-2.5 bg-brand/30" />,
      )}
      {average != null && (
        <span
          className="absolute top-1/2 h-4 w-0.5 -translate-x-1/2 -translate-y-1/2 rounded-full bg-muted-foreground/70"
          style={{ left: pct(average) }}
        />
      )}
    </>
  );
}

/** The figure event by event, oldest on the left, with the others' average as a dashed line across. */
function Course({ xs, ys, average }: { xs: number[]; ys: number[]; average: number | null }) {
  return (
    <svg
      className="absolute inset-0 size-full overflow-visible"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
      aria-hidden
    >
      {average != null && (
        <line
          x1="0"
          x2="100"
          y1={(1 - average) * 100}
          y2={(1 - average) * 100}
          className="stroke-muted-foreground/60"
          strokeWidth="1"
          strokeDasharray="3 3"
          vectorEffect="non-scaling-stroke"
        />
      )}
      <polyline
        points={xs.map((x, index) => `${(x * 100).toFixed(2)},${(ys[index]! * 100).toFixed(2)}`).join(" ")}
        fill="none"
        className="stroke-brand/70"
        strokeWidth="1.5"
        strokeLinejoin="round"
        strokeLinecap="round"
        vectorEffect="non-scaling-stroke"
      />
    </svg>
  );
}

/** Which event the pointer is on: when it was, and each figure of the comparison, the drawn one first to the eye. */
function EventDetails<K extends string>({
  target,
  record,
  spec,
  specs,
  thisLabel,
}: {
  target: ChartPoint;
  record: Record<K, number | null>;
  spec: FigureSpec<K>;
  specs: FigureSpec<K>[];
  thisLabel: string;
}) {
  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <span className="font-medium">
          <DateTime at={target.at} format="weekdayDate" />
          <span className="font-normal text-muted-foreground">
            {" · "}
            <DateTime at={target.at} format="time" />
          </span>
        </span>
        {target.current && <Badge className="px-2 py-0 text-[11px]">{thisLabel}</Badge>}
      </div>
      <dl className="mt-2 grid grid-cols-[auto_auto] gap-x-5 gap-y-0.5 tabular-nums">
        {specs.map((s) => {
          const value = record[s.key];
          if (value == null) return null;
          const drawn = s.key === spec.key;
          return (
            <Fragment key={s.key}>
              <dt className={drawn ? "font-medium" : "text-muted-foreground"}>{s.label}</dt>
              <dd className={cn("text-right", drawn ? "font-medium" : "text-muted-foreground")}>{s.format(value)}</dd>
            </Fragment>
          );
        })}
      </dl>
    </>
  );
}

/** Room between a dot and its popup. */
const POPUP_GAP_PX = 12;
/** And between the popup and the edge of the window. */
const POPUP_MARGIN_PX = 8;

/**
 * The popup over a point of the viewport: above it and centred while there is
 * room, else below, and never off either side. Drawn into the body because
 * the table the chart sits in scrolls sideways in its own box, which would
 * cut off anything reaching outside it.
 */
function Popup({ x, y, children }: { x: number; y: number; children: ReactNode }) {
  const box = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const element = box.current;
    if (!element) return;
    const { offsetWidth: width, offsetHeight: height } = element;
    const left = Math.max(POPUP_MARGIN_PX, Math.min(x - width / 2, window.innerWidth - width - POPUP_MARGIN_PX));
    const above = y - POPUP_GAP_PX - height;
    element.style.left = `${left}px`;
    element.style.top = `${above >= POPUP_MARGIN_PX ? above : y + POPUP_GAP_PX}px`;
    element.style.visibility = "visible";
  });
  return createPortal(
    <div
      ref={box}
      role="tooltip"
      className="pointer-events-none fixed z-50 min-w-48 rounded-lg border bg-popover px-3 py-2.5 text-xs text-popover-foreground shadow-overlay"
      style={{ left: 0, top: 0, visibility: "hidden" }}
    >
      {children}
    </div>,
    document.body,
  );
}
