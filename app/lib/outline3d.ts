import type { TyreCorner } from "@shared/tyres";
import type { CarModel, Mesh, Vec3 } from "@/lib/carModel";

/**
 * Turns the car model into SVG paths for one point of view. A line drawing needs
 * to know which lines the car itself hides, so the solid parts are first drawn
 * into a small depth buffer that is never shown, and each line is then split
 * into the stretches in front of it and the stretches behind.
 */

export const VIEW = { width: 480, height: 340 } as const;

export interface Pose {
  /** Degrees round the car: 0 is straight behind it, positive from its left. */
  yaw: number;
  /** Degrees above the ground. */
  pitch: number;
}

/**
 * The turn stops well short of side-on. Within these limits the car's left stays
 * on the left of the picture and its front at the top, which is where the
 * readings beside it are. The tilt stops where the car's length still fits.
 */
export const POSE_LIMITS = { yaw: [-55, 55], pitch: [24, 48] } as const;
export const DEFAULT_POSE: Pose = { yaw: 30, pitch: 36 };

export function clampPose({ yaw, pitch }: Pose): Pose {
  const clamp = (value: number, [min, max]: readonly [number, number]) => Math.min(max, Math.max(min, value));
  return { yaw: clamp(yaw, POSE_LIMITS.yaw), pitch: clamp(pitch, POSE_LIMITS.pitch) };
}

export interface Strokes {
  visible: string;
  hidden: string;
}

export interface WheelDrawing {
  corner: TyreCorner;
  hub: [x: number, y: number];
  /** Whether the outer face looks this way; the others show only through the car. */
  faces: boolean;
  outline: Strokes;
  /** Rim and spokes, or only the rim when the wheel's face points away. */
  detail: Strokes;
  /** The tyre's rubber, with the rim cut out where it can be seen. */
  fill: string;
}

export interface CarDrawing {
  /** The edge of the body against what is behind it. */
  contour: string;
  /** The whole body as one shape. */
  silhouette: string;
  lines: Strokes;
  glass: string;
  arches: string;
  shadow: string;
  wheels: WheelDrawing[];
}

type Projected = readonly [x: number, y: number, depth: number];

const TARGET: Vec3 = [-0.2, 0, 0.55];
const DISTANCE = 11;
const FOCAL = 880;

/** Depth buffer cells are this many view units across. */
const CELL = 2;
const COLUMNS = VIEW.width / CELL;
const ROWS = VIEW.height / CELL;
/** How far behind the surface a line on it may measure and still count as on it, metres. */
const BIAS = 0.045;

function camera({ yaw, pitch }: Pose) {
  const a = (yaw * Math.PI) / 180;
  const b = (pitch * Math.PI) / 180;
  const back: Vec3 = [-Math.cos(a) * Math.cos(b), Math.sin(a) * Math.cos(b), Math.sin(b)];
  const right: Vec3 = [-Math.sin(a), -Math.cos(a), 0];
  const up: Vec3 = [Math.cos(a) * Math.sin(b), -Math.sin(a) * Math.sin(b), Math.cos(b)];
  const eye: Vec3 = [TARGET[0] + back[0] * DISTANCE, TARGET[1] + back[1] * DISTANCE, TARGET[2] + back[2] * DISTANCE];
  const project = (p: Vec3): Projected => {
    const x = p[0] - TARGET[0];
    const y = p[1] - TARGET[1];
    const z = p[2] - TARGET[2];
    const depth = DISTANCE - (x * back[0] + y * back[1] + z * back[2]);
    const scale = FOCAL / depth;
    return [
      VIEW.width / 2 + (x * right[0] + y * right[1]) * scale,
      VIEW.height / 2 - (x * up[0] + y * up[1] + z * up[2]) * scale,
      depth,
    ];
  };
  return { eye, project };
}

function rasterise(buffer: Float32Array, points: Projected[], triangles: Mesh["triangles"]) {
  for (const [i, j, k] of triangles) {
    const [ax, ay, az] = points[i]!;
    const [bx, by, bz] = points[j]!;
    const [cx, cy, cz] = points[k]!;
    const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
    if (Math.abs(area) < 1e-6) continue;
    const x0 = Math.max(0, Math.ceil(Math.min(ax, bx, cx) / CELL - 0.5));
    const x1 = Math.min(COLUMNS - 1, Math.floor(Math.max(ax, bx, cx) / CELL - 0.5));
    const y0 = Math.max(0, Math.ceil(Math.min(ay, by, cy) / CELL - 0.5));
    const y1 = Math.min(ROWS - 1, Math.floor(Math.max(ay, by, cy) / CELL - 0.5));
    for (let row = y0; row <= y1; row++) {
      const y = (row + 0.5) * CELL;
      for (let column = x0; column <= x1; column++) {
        const x = (column + 0.5) * CELL;
        const v = ((x - ax) * (cy - ay) - (y - ay) * (cx - ax)) / area;
        const w = ((bx - ax) * (y - ay) - (by - ay) * (x - ax)) / area;
        if (v < 0 || w < 0 || v + w > 1) continue;
        const depth = az + v * (bz - az) + w * (cz - az);
        const cell = row * COLUMNS + column;
        if (depth < buffer[cell]!) buffer[cell] = depth;
      }
    }
  }
}

/**
 * Whether the solids leave a point in sight. The farthest of the cell and its
 * neighbours decides, so a line along the car's own edge is not lost to the
 * cells it shares with the surface in front.
 */
function inSight(buffer: Float32Array, [x, y, depth]: Projected): boolean {
  const column = Math.floor(x / CELL);
  const row = Math.floor(y / CELL);
  for (let r = row - 1; r <= row + 1; r++) {
    for (let c = column - 1; c <= column + 1; c++) {
      if (r < 0 || c < 0 || r >= ROWS || c >= COLUMNS) return true;
      if (depth <= buffer[r * COLUMNS + c]! + BIAS) return true;
    }
  }
  return false;
}

const point = (p: Projected) => `${p[0].toFixed(1)} ${p[1].toFixed(1)}`;
const pathOf = (points: Projected[]) => (points.length < 2 ? "" : `M${points.map(point).join("L")}`);
const closed = (points: Projected[]) => `${pathOf(points)}Z`;

function split(buffer: Float32Array, polylines: Projected[][]): Strokes {
  const strokes: Strokes = { visible: "", hidden: "" };
  for (const line of polylines) {
    const dense: Projected[] = line.slice(0, 1);
    for (let i = 1; i < line.length; i++) {
      const a = line[i - 1]!;
      const b = line[i]!;
      const steps = Math.max(1, Math.ceil(Math.hypot(b[0] - a[0], b[1] - a[1]) / 3));
      for (let s = 1; s <= steps; s++) {
        const t = s / steps;
        dense.push([a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]);
      }
    }
    const sight = dense.map((p) => inSight(buffer, p));
    // A stretch of one or two samples is the depth buffer's grain, not the car.
    for (let i = 1, from = 0; i <= sight.length; i++) {
      if (i < sight.length && sight[i] === sight[from]) continue;
      if (from > 0 && i < sight.length && i - from < 3) sight.fill(sight[from - 1]!, from, i);
      else from = i;
    }
    let start = 0;
    for (let i = 1; i <= dense.length; i++) {
      if (i < dense.length && sight[i] === sight[start]) continue;
      // Runs share their end point, so the line has no gap where it changes.
      strokes[sight[start] ? "visible" : "hidden"] += pathOf(dense.slice(start, Math.min(i + 1, dense.length)));
      start = i;
    }
  }
  return strokes;
}

/**
 * Joins segments that meet end to end. Drawn as one line the contour gets proper
 * joins; as hundreds of short ones it would show a bead at every end.
 */
function chain(segments: { from: string; to: string; a: Projected; b: Projected }[]): Projected[][] {
  const ends = new Map<string, number[]>();
  segments.forEach(({ from, to }, i) => {
    for (const end of [from, to]) ends.set(end, [...(ends.get(end) ?? []), i]);
  });
  const used = new Set<number>();
  const follow = (end: string): Projected[] => {
    const points: Projected[] = [];
    for (;;) {
      const next = ends.get(end)?.find((i) => !used.has(i));
      if (next === undefined) return points;
      used.add(next);
      const { from, to, a, b } = segments[next]!;
      points.push(from === end ? b : a);
      end = from === end ? to : from;
    }
  };
  const chains: Projected[][] = [];
  segments.forEach(({ from, to, a, b }, i) => {
    if (used.has(i)) return;
    used.add(i);
    chains.push([...follow(from).reverse(), a, b, ...follow(to)]);
  });
  return chains;
}

/** Where the surface turns away from the eye, traced through the mesh. */
function contourOf(mesh: Mesh, points: Projected[], eye: Vec3): Projected[][] {
  const facing = mesh.vertices.map((v, i) => {
    const n = mesh.normals[i]!;
    return n[0] * (eye[0] - v[0]) + n[1] * (eye[1] - v[1]) + n[2] * (eye[2] - v[2]);
  });
  const segments: Parameters<typeof chain>[0] = [];
  for (const triangle of mesh.triangles) {
    const crossing: Projected[] = [];
    const edges: string[] = [];
    for (let e = 0; e < 3; e++) {
      const i = triangle[e]!;
      const j = triangle[(e + 1) % 3]!;
      const a = facing[i]!;
      const b = facing[j]!;
      if (a > 0 === b > 0) continue;
      const t = a / (a - b);
      const p = points[i]!;
      const q = points[j]!;
      edges.push(i < j ? `${i}-${j}` : `${j}-${i}`);
      crossing.push([p[0] + (q[0] - p[0]) * t, p[1] + (q[1] - p[1]) * t, p[2] + (q[2] - p[2]) * t]);
    }
    if (crossing.length === 2) segments.push({ from: edges[0]!, to: edges[1]!, a: crossing[0]!, b: crossing[1]! });
  }
  return chain(segments);
}

function hull(points: Projected[]): Projected[] {
  const sorted = [...points].sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  const half = (list: Projected[]) => {
    const chain: Projected[] = [];
    for (const p of list) {
      while (chain.length > 1) {
        const a = chain[chain.length - 2]!;
        const b = chain[chain.length - 1]!;
        if ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0]) > 0) break;
        chain.pop();
      }
      chain.push(p);
    }
    return chain.slice(0, -1);
  };
  return [...half(sorted), ...half(sorted.reverse())];
}

export function drawCar(car: CarModel, pose: Pose): CarDrawing {
  const { eye, project } = camera(pose);
  const buffer = new Float32Array(COLUMNS * ROWS).fill(Infinity);
  const body = car.body.vertices.map(project);
  rasterise(buffer, body, car.body.triangles);
  for (const wheel of car.wheels) rasterise(buffer, wheel.mesh.vertices.map(project), wheel.mesh.triangles);

  const contour = contourOf(car.body, body, eye);
  return {
    contour: split(buffer, contour).visible,
    silhouette: contour.map(closed).join(""),
    lines: split(
      buffer,
      car.lines.map((line) => line.map(project)),
    ),
    glass: car.glass
      .map((pane) => pane.map(project))
      .filter((pane) => pane.filter((p) => inSight(buffer, p)).length > pane.length * 0.8)
      .map(closed)
      .join(""),
    arches: car.arches
      .filter(({ side, outline }) => (eye[1] - outline[0]![1]) * side > 0)
      .map(({ outline }) => closed(outline.map(project)))
      .join(""),
    shadow: closed(car.shadow.map(project)),
    wheels: car.wheels.map((wheel) => {
      const outer = wheel.outer.map(project);
      const rim = wheel.rim.map(project);
      const faces = (eye[1] - wheel.hub[1]) * wheel.side > 0;
      const edge = hull([...outer, ...(faces ? wheel.lip : wheel.inner).map(project)]);
      const [x, y] = project(wheel.hub);
      return {
        corner: wheel.corner,
        hub: [x, y],
        faces,
        outline: split(buffer, [[...edge, edge[0]!], ...(faces ? [outer] : [])]),
        detail: split(
          buffer,
          faces
            ? [rim, wheel.shoulder.map(project), ...wheel.spokes.map((spoke) => spoke.map(project))]
            : [wheel.innerRim.map(project)],
        ),
        fill: closed(edge) + (faces ? closed(rim) : ""),
      };
    }),
  };
}
