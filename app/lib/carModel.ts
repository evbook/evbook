import type { TyreCorner } from "@shared/tyres";

/**
 * A generic electric hatchback as geometry: no make's car, just enough of one
 * to say where the wheels are. Metres; x runs forward, y to the car's left and
 * z up, with the origin on the ground in the middle of the car.
 *
 * The body is one surface, `bodyPoint(x, u)`: a cross-section that changes along
 * the length. u is 0 on the roof's centre line and goes out over the roof rail
 * and the belt line and under the sill to ±1, positive on the left. Every line drawn on the
 * body (glass, doors, lamps) is a list of points on that same surface, so a
 * line can never float off it.
 */

export type Vec3 = readonly [x: number, y: number, z: number];

export interface Mesh {
  vertices: Vec3[];
  normals: Vec3[];
  triangles: [number, number, number][];
}

const HALF_LENGTH = 2.3;
const HALF_WIDTH = 0.93;
const AXLE = 1.4;
export const WHEEL_RADIUS = 0.35;
const ARCH_RADIUS = 0.42;

/** Where along |u| the cross-section turns. */
const RAIL = 0.3;
const BELT = 0.5;
const SILL = 0.85;

/** Side-view curves as [x, z], front to back. */
const ROOF: [number, number][] = [
  [2.3, 0.74],
  [2.1, 0.83],
  [1.6, 0.94],
  [1.05, 1.02],
  [0.65, 1.23],
  [0.2, 1.42],
  [-0.35, 1.49],
  [-1.0, 1.43],
  [-1.5, 1.29],
  [-2.0, 1.06],
  [-2.3, 0.98],
];
const SHOULDER: [number, number][] = [
  [2.3, 0.7],
  [2.0, 0.77],
  [1.05, 0.91],
  [-1.0, 0.98],
  [-2.3, 0.94],
];
const UNDERSIDE: [number, number][] = [
  [2.3, 0.34],
  [1.9, 0.22],
  [-1.9, 0.22],
  [-2.3, 0.38],
];

/** Monotone cubic through the points: smooth, and never overshoots one. */
function curve(points: [number, number][]): (x: number) => number {
  const p = [...points].sort((a, b) => a[0] - b[0]);
  const slope = p.slice(1).map((q, i) => (q[1] - p[i]![1]) / (q[0] - p[i]![0]));
  const tangent = p.map((_, i) => {
    const before = slope[i - 1] ?? slope[i]!;
    const after = slope[i] ?? before;
    return before * after <= 0 ? 0 : (2 * before * after) / (before + after);
  });
  return (x) => {
    let i = 0;
    while (i < p.length - 2 && x > p[i + 1]![0]) i++;
    const [x0, y0] = p[i]!;
    const [x1, y1] = p[i + 1]!;
    const h = x1 - x0;
    const t = Math.min(1, Math.max(0, (x - x0) / h));
    const t2 = t * t;
    const t3 = t2 * t;
    return (
      (2 * t3 - 3 * t2 + 1) * y0 +
      (t3 - 2 * t2 + t) * h * tangent[i]! +
      (3 * t2 - 2 * t3) * y1 +
      (t3 - t2) * h * tangent[i + 1]!
    );
  };
}

const roofAt = curve(ROOF);
const shoulderAt = curve(SHOULDER);
const undersideAt = curve(UNDERSIDE);
const widthAt = (x: number) => HALF_WIDTH * (1 - Math.min(1, Math.abs(x / HALF_LENGTH)) ** 9) ** 0.45;

export function bodyPoint(x: number, u: number): Vec3 {
  const side = u < 0 ? -1 : 1;
  const a = Math.abs(u);
  const width = widthAt(x);
  const roof = roofAt(x);
  const belt = shoulderAt(x);
  const cabin = roof - belt;
  // The glass leans in more the taller the cabin is; over the bonnet there is
  // no cabin and the rail lies just inside the shoulder.
  const railY = width * (0.94 - 0.5 * cabin);
  const railZ = belt + cabin * 0.86;
  const beltY = width * 0.97;
  if (a <= RAIL) {
    const t = a / RAIL;
    return [x, side * railY * t, roof - (roof - railZ) * t ** 2.4];
  }
  if (a <= BELT) {
    const t = (a - RAIL) / (BELT - RAIL);
    return [x, side * (railY + (beltY - railY) * t), railZ + (belt - railZ) * t];
  }
  const under = undersideAt(x);
  if (a <= SILL) {
    const t = (a - BELT) / (SILL - BELT);
    return [x, side * width * (0.97 + 0.12 * t - 0.15 * t * t), belt + (under - belt) * t];
  }
  const t = (a - SILL) / (1 - SILL);
  return [x, side * width * 0.94 * (1 - t), under];
}

/** The point on the body's flank at a height, on the left (1) or right (-1). */
function flank(x: number, z: number, side: 1 | -1): Vec3 {
  const belt = shoulderAt(x);
  const t = Math.min(1, Math.max(0, (belt - z) / (belt - undersideAt(x))));
  return bodyPoint(x, side * (BELT + t * (SILL - BELT)));
}

function range(from: number, to: number, steps: number): number[] {
  return Array.from({ length: steps + 1 }, (_, i) => from + ((to - from) * i) / steps);
}

const sub = (a: Vec3, b: Vec3): Vec3 => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const cross = (a: Vec3, b: Vec3): Vec3 => [
  a[1] * b[2] - a[2] * b[1],
  a[2] * b[0] - a[0] * b[2],
  a[0] * b[1] - a[1] * b[0],
];

function buildBody(): Mesh {
  // Stations bunch up towards the bumpers, where the plan view turns fastest.
  const xs = range(-1, 1, 56).map((t) => HALF_LENGTH * Math.sin((t * Math.PI) / 2));
  const us = range(-1, 1, 48);
  const vertices = xs.flatMap((x) => us.map((u) => bodyPoint(x, u)));
  const triangles: Mesh["triangles"] = [];
  const sums = vertices.map(() => [0, 0, 0] as [number, number, number]);
  const add = (a: number, b: number, c: number) => {
    triangles.push([a, b, c]);
    const n = cross(sub(vertices[b]!, vertices[a]!), sub(vertices[c]!, vertices[a]!));
    for (const i of [a, b, c]) for (const k of [0, 1, 2] as const) sums[i]![k] += n[k];
  };
  for (let i = 0; i < xs.length - 1; i++) {
    for (let j = 0; j < us.length - 1; j++) {
      const a = i * us.length + j;
      const b = a + us.length;
      add(a, b, b + 1);
      add(a, b + 1, a + 1);
    }
  }
  return { vertices, normals: sums, triangles };
}

/** Lines drawn on the body, and the panes of glass, which also take a tint. */
function buildLines(): Pick<CarModel, "lines" | "glass" | "arches"> {
  const lines: Vec3[][] = [];
  const glass: Vec3[][] = [];
  const arches: CarModel["arches"] = [];
  const on = (points: [number, number][]) => points.map(([x, u]) => bodyPoint(x, u));
  /** Across the car at about x, bowed forward (or back) in the middle. */
  const across = (x: number, bow: number, reach = RAIL * 0.92): [number, number][] =>
    range(-1, 1, 24).map((t) => [x + bow * (1 - t * t), t * reach]);

  const pane = (points: [number, number][]) => {
    const loop = on([...points, points[0]!]);
    lines.push(loop);
    glass.push(loop);
  };
  pane([...across(1.0, 0.12), ...across(0.24, 0.08).reverse()]);
  pane([...across(-1.12, -0.06), ...across(-1.92, -0.08).reverse()]);
  pane([...across(0.08, 0.08, RAIL * 0.78), ...across(-0.98, -0.05, RAIL * 0.78).reverse()]);
  // The bonnet's leading edge.
  lines.push(on(across(2.08, 0.1)));

  for (const side of [1, -1] as const) {
    const at = (x: number, u: number) => [x, side * u] as [number, number];
    const door = (x: number) => range(BELT + 0.01, SILL - 0.04, 12).map((u) => at(x, u));
    const sideWindow = (front: number, back: number, topFront: number, topBack: number) =>
      pane([
        ...range(front, back, 16).map((x) => at(x, BELT - 0.02)),
        ...range(topBack, topFront, 16).map((x) => at(x, RAIL + 0.03)),
      ]);
    sideWindow(0.86, -0.28, 0.62, -0.28);
    sideWindow(-0.36, -1.5, -0.36, -1.28);

    lines.push(on(range(2.08, -2.1, 60).map((x) => at(x, BELT))));
    lines.push(on(range(2.08, -2.06, 60).map((x) => at(x, RAIL))));
    lines.push(on(door(0.8)), on(door(-0.32)));
    // The rear door's edge stops at the wheel arch.
    lines.push(range(0.95, 0.66, 8).map((z) => flank(-1.08 + (0.95 - z) * 0.2, z, side)));
    for (const x of [-0.05, -0.85]) lines.push(range(x, x - 0.18, 2).map((v) => flank(v, 0.85, side)));

    for (const axle of [AXLE, -AXLE]) {
      const start = Math.asin((WHEEL_RADIUS - 0.24) / ARCH_RADIUS);
      const outline = range(-start, Math.PI + start, 40).map((angle) =>
        flank(axle + ARCH_RADIUS * Math.cos(angle), WHEEL_RADIUS + ARCH_RADIUS * Math.sin(angle), side),
      );
      lines.push(outline);
      arches.push({ side, outline });
    }

    // Headlamp, and half of the light bar that runs across the tail.
    const band = (from: number, to: number, z: number) =>
      range(0, 1, 16).map((t) => flank(from + (to - from) * Math.sin((t * Math.PI) / 2), z, side));
    const lamp = [...band(1.98, 2.26, 0.67), ...band(1.98, 2.26, 0.61).reverse()];
    lines.push([...lamp, lamp[0]!]);
    const top = band(-2.02, -HALF_LENGTH, 0.83);
    lines.push([...[...top].reverse(), ...band(-2.02, -HALF_LENGTH, 0.76)]);
    // Where each bumper meets the body.
    lines.push(range(0, 1, 14).map((t) => flank(-1.98 - 0.32 * Math.sin((t * Math.PI) / 2), 0.55, side)));
    lines.push(range(0, 1, 14).map((t) => flank(1.98 + 0.32 * Math.sin((t * Math.PI) / 2), 0.46, side)));

    // Door mirror.
    lines.push(
      range(0, 2 * Math.PI, 20).map(
        (a) => [0.72 + 0.03 * Math.cos(a), side * (1.02 + 0.1 * Math.cos(a)), 1.02 + 0.06 * Math.sin(a)] as Vec3,
      ),
    );
  }
  return { lines, glass, arches };
}

export interface WheelModel {
  corner: TyreCorner;
  /** The middle of the outer face. */
  hub: Vec3;
  /** Which way the outer face looks along y. */
  side: 1 | -1;
  outer: Vec3[];
  /** The same circle at the tyre's inner edge, deep under the car. */
  inner: Vec3[];
  /** And where the tyre meets the bodywork: all of it that shows from outside. */
  lip: Vec3[];
  /** Where tread turns into sidewall. */
  shoulder: Vec3[];
  rim: Vec3[];
  /** The rim seen from under the car. */
  innerRim: Vec3[];
  spokes: Vec3[][];
  mesh: Mesh;
}

function buildWheel(corner: TyreCorner): WheelModel {
  const side = corner[1] === "l" ? 1 : -1;
  const x = corner[0] === "f" ? AXLE : -AXLE;
  // Proud of the body by a hair, so the arch never covers the tyre's face.
  const face = side * (HALF_WIDTH + 0.035);
  const back = side * (HALF_WIDTH - 0.2);
  const at = (radius: number, angle: number, y: number): Vec3 => [
    x + radius * Math.cos(angle),
    y,
    WHEEL_RADIUS + radius * Math.sin(angle),
  ];
  const angles = range(0, 2 * Math.PI, 40);
  const outer = angles.map((a) => at(WHEEL_RADIUS, a, face));
  const inner = angles.map((a) => at(WHEEL_RADIUS, a, back));
  const hub: Vec3 = [x, face, WHEEL_RADIUS];
  const vertices = [hub, ...outer, ...inner];
  const triangles: Mesh["triangles"] = [];
  for (let i = 1; i < angles.length; i++) {
    const j = i + angles.length;
    triangles.push([0, i, i + 1], [i, j, j + 1], [i, j + 1, i + 1]);
  }
  const spokes = range(0, 4, 4).map((i) => {
    const a = Math.PI / 2 + (i * 2 * Math.PI) / 5;
    return [at(0.225, a - 0.2, face), at(0.07, a - 0.45, face), at(0.07, a + 0.45, face), at(0.225, a + 0.2, face)];
  });
  return {
    corner,
    hub,
    side,
    outer,
    inner,
    lip: angles.map((a) => at(WHEEL_RADIUS, a, side * (HALF_WIDTH - 0.02))),
    shoulder: angles.map((a) => at(WHEEL_RADIUS - 0.035, a, face)),
    rim: angles.map((a) => at(0.23, a, face)),
    innerRim: angles.map((a) => at(0.23, a, back)),
    spokes,
    mesh: { vertices, normals: [], triangles },
  };
}

export interface CarModel {
  body: Mesh;
  lines: Vec3[][];
  glass: Vec3[][];
  /** The dark of each wheel arch, with the side of the car it is on. */
  arches: { side: 1 | -1; outline: Vec3[] }[];
  wheels: WheelModel[];
  /** The car's footprint on the ground. */
  shadow: Vec3[];
}

function buildCar(): CarModel {
  const ends = range(-Math.PI / 2, Math.PI / 2, 48).map((a) => HALF_LENGTH * Math.sin(a));
  return {
    body: buildBody(),
    ...buildLines(),
    wheels: (["fl", "fr", "rl", "rr"] as const).map(buildWheel),
    shadow: [
      ...ends.map((x): Vec3 => [x, widthAt(x), 0]),
      ...[...ends].reverse().map((x): Vec3 => [x, -widthAt(x), 0]),
    ],
  };
}

let model: CarModel | undefined;

/** Built on first use: only the Health page draws it. */
export function carModel(): CarModel {
  return (model ??= buildCar());
}
