import { useCallback, useEffect, useId, useMemo, useRef, useState, type PointerEvent } from "react";
import type { TyreCorner, TyreStatus } from "@shared/tyres";
import { needsAttention } from "@shared/tyres";
import { carModel } from "@/lib/carModel";
import { DEFAULT_POSE, VIEW, clampPose, drawCar, type CarDrawing, type Pose, type WheelDrawing } from "@/lib/outline3d";
import { cn } from "@/lib/utils";

const COLOR: Record<TyreStatus, string> = {
  ok: "var(--success)",
  low: "var(--warning)",
  high: "var(--warning)",
  "very-low": "var(--destructive)",
  fault: "var(--destructive)",
  unknown: "var(--muted-foreground)",
};

/**
 * Where each reading's leader line enters the picture: from the side when the
 * readings stand beside the car, from above and below when a narrow screen
 * stacks them.
 */
const BESIDE: Record<TyreCorner, [number, number]> = {
  fl: [0, VIEW.height * 0.24],
  fr: [VIEW.width, VIEW.height * 0.24],
  rl: [0, VIEW.height * 0.76],
  rr: [VIEW.width, VIEW.height * 0.76],
};
const STACKED: Record<TyreCorner, [number, number]> = {
  fl: [VIEW.width * 0.24, 0],
  fr: [VIEW.width * 0.76, 0],
  rl: [VIEW.width * 0.24, VIEW.height],
  rr: [VIEW.width * 0.76, VIEW.height],
};

/** How long the car takes to cover most of the way to where it was turned, ms. */
const EASE_MS = 90;
/** It turns into place once, from here, which is also what says it can be turned. */
const ENTRANCE: Pose = { yaw: -12, pitch: 46 };

const stillness = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/**
 * The pose on screen, and a way to send it somewhere: it eases after its target,
 * or goes straight there for a reader who asked for less motion.
 */
function useEasedPose(): { pose: Pose; turn: (next: (target: Pose) => Pose) => void } {
  const [pose, setPose] = useState<Pose>(() => (stillness() ? DEFAULT_POSE : ENTRANCE));
  const target = useRef<Pose>(DEFAULT_POSE);
  const shown = useRef<Pose>(pose);
  const frame = useRef(0);

  const run = useCallback(() => {
    if (frame.current) return;
    let last = performance.now();
    const tick = (now: number) => {
      const to = target.current;
      const from = shown.current;
      const part = stillness() ? 1 : 1 - Math.exp(-Math.max(0, now - last) / EASE_MS);
      last = now;
      const yaw = from.yaw + (to.yaw - from.yaw) * part;
      const pitch = from.pitch + (to.pitch - from.pitch) * part;
      const arrived = Math.abs(to.yaw - yaw) < 0.05 && Math.abs(to.pitch - pitch) < 0.05;
      shown.current = arrived ? to : { yaw, pitch };
      setPose(shown.current);
      frame.current = arrived ? 0 : requestAnimationFrame(tick);
    };
    frame.current = requestAnimationFrame(tick);
  }, []);

  const turn = useCallback(
    (next: (target: Pose) => Pose) => {
      target.current = clampPose(next(target.current));
      run();
    },
    [run],
  );

  useEffect(
    () => () => {
      cancelAnimationFrame(frame.current);
      frame.current = 0;
    },
    [],
  );
  return { pose, turn };
}

/** Where a leader line stops: at the tyre's edge rather than across its face. */
function leader([x0, y0]: [number, number], [x1, y1]: [number, number]): string {
  const length = Math.hypot(x1 - x0, y1 - y0) || 1;
  const stop = Math.max(0, 1 - 7 / length);
  return `M${x0} ${y0}L${(x0 + (x1 - x0) * stop).toFixed(1)} ${(y0 + (y1 - y0) * stop).toFixed(1)}`;
}

/** One view of the car, as the contents of an SVG. */
export function CarSketch({ car, statuses }: { car: CarDrawing; statuses: Record<TyreCorner, TyreStatus> }) {
  const id = useId();
  const wheel = (drawing: WheelDrawing) => {
    const status = statuses[drawing.corner];
    const warns = needsAttention(status);
    const near = drawing.faces;
    return (
      <g key={drawing.corner} data-corner={drawing.corner} stroke={COLOR[status]}>
        <path
          d={drawing.fill}
          stroke="none"
          fill={COLOR[status]}
          fillRule="evenodd"
          opacity={(near ? 0.26 : 0.1) * (warns ? 1.5 : 1)}
        />
        <path d={drawing.outline.hidden} strokeWidth={1.1} opacity={warns ? 0.75 : 0.45} />
        <path d={drawing.outline.visible} strokeWidth={warns ? 2.2 : 1.7} />
        <path d={drawing.detail.hidden} strokeWidth={0.8} opacity={0.3} />
        <path d={drawing.detail.visible} strokeWidth={0.9} opacity={0.8} />
        {[BESIDE, STACKED].map((anchors, i) => (
          <path
            key={i}
            className={i === 0 ? "hidden sm:block" : "sm:hidden"}
            d={leader(anchors[drawing.corner], drawing.hub)}
            strokeWidth={1}
            opacity={0.45}
          />
        ))}
        <circle cx={drawing.hub[0]} cy={drawing.hub[1]} r={2.6} fill={COLOR[status]} stroke="none" />
      </g>
    );
  };

  return (
    <>
      <filter id={`${id}-blur`} x="-20%" y="-20%" width="140%" height="140%">
        <feGaussianBlur stdDeviation="7" />
      </filter>
      <linearGradient id={`${id}-body`} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="var(--foreground)" stopOpacity="0.02" />
        <stop offset="1" stopColor="var(--foreground)" stopOpacity="0.09" />
      </linearGradient>
      <path d={car.shadow} fill="var(--foreground)" opacity={0.12} filter={`url(#${id}-blur)`} />
      {/* The body is solid to its shadow, and see-through only to its own lines. */}
      <path d={car.silhouette} fill="var(--card)" />
      <path d={car.silhouette} fill={`url(#${id}-body)`} />
      {car.wheels.filter((w) => !w.faces).map(wheel)}
      <g stroke="var(--foreground)">
        <path d={car.lines.hidden} strokeWidth={0.7} opacity={0.08} />
        <path d={car.arches} stroke="none" fill="var(--foreground)" opacity={0.14} />
        <path d={car.glass} stroke="none" fill="var(--foreground)" opacity={0.07} />
        <path d={car.lines.visible} strokeWidth={0.9} opacity={0.45} />
        <path d={car.contour} strokeWidth={1.7} opacity={0.9} />
      </g>
      {car.wheels.filter((w) => w.faces).map(wheel)}
    </>
  );
}

/**
 * The car in outline with each tyre in its status's colour, seen from behind and
 * above so that left is left and the front is at the top. Dragging turns it.
 * Lines the car hides stay faintly visible, which keeps all four tyres in view.
 *
 * A picture of what the readings around it already say in words, so it is
 * hidden from screen readers and takes no focus.
 */
export function TyreCar({ statuses, className }: { statuses: Record<TyreCorner, TyreStatus>; className?: string }) {
  const { pose, turn } = useEasedPose();
  const picture = useRef<SVGSVGElement>(null);
  const drag = useRef<{ x: number; y: number } | null>(null);
  const car = useMemo(() => drawCar(carModel(), pose), [pose]);

  // The entrance waits until the car is on screen: the tile starts below the fold.
  useEffect(() => {
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        observer.disconnect();
        turn((target) => target);
      },
      { threshold: 0.4 },
    );
    observer.observe(picture.current!);
    return () => observer.disconnect();
  }, [turn]);

  const move = (event: PointerEvent) => {
    const from = drag.current;
    if (!from) return;
    const dx = event.clientX - from.x;
    const dy = event.clientY - from.y;
    drag.current = { x: event.clientX, y: event.clientY };
    turn((was) => ({ yaw: was.yaw + dx * 0.4, pitch: was.pitch + dy * 0.3 }));
  };
  const drop = () => {
    drag.current = null;
  };

  return (
    <svg
      ref={picture}
      aria-hidden="true"
      data-testid="tyre-car"
      viewBox={`0 0 ${VIEW.width} ${VIEW.height}`}
      // pan-y: a sideways drag turns the car, an upward one still scrolls a phone.
      className={cn("block w-full cursor-grab touch-pan-y select-none active:cursor-grabbing", className)}
      fill="none"
      strokeLinecap="round"
      strokeLinejoin="round"
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        drag.current = { x: event.clientX, y: event.clientY };
      }}
      onPointerMove={move}
      onPointerUp={drop}
      onPointerCancel={drop}
      onDoubleClick={() => turn(() => DEFAULT_POSE)}
    >
      {/* Takes the drag anywhere in the picture, not only on a line. */}
      <rect width={VIEW.width} height={VIEW.height} fill="transparent" />
      <CarSketch car={car} statuses={statuses} />
    </svg>
  );
}
