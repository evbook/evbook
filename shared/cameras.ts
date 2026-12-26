/** Fixed-camera passes for a drive: where the route came within range of a camera, and at what speed. */

export interface SpeedCamera {
  id: string;
  name: string;
  city: string;
  lat: number;
  lon: number;
  limitKmh: number | null;
  /**
   * Lowest fined speed under the country's enforcement tolerance, baked
   * into the dataset at generation time. Null when no limit is known;
   * absent on hand-built fixtures, where the posted limit is the threshold.
   */
  fineFromKmh?: number | null;
}

/** Bounding box of a camera dataset, for pre-filtering tracks by region. */
export interface CamerasBbox {
  minLat: number;
  maxLat: number;
  minLon: number;
  maxLon: number;
}

export function camerasBbox(cameras: readonly SpeedCamera[]): CamerasBbox | null {
  if (cameras.length === 0) return null;
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const c of cameras) {
    if (c.lat < minLat) minLat = c.lat;
    if (c.lat > maxLat) maxLat = c.lat;
    if (c.lon < minLon) minLon = c.lon;
    if (c.lon > maxLon) maxLon = c.lon;
  }
  return { minLat, maxLat, minLon, maxLon };
}

export interface CameraPoint {
  at: number;
  latitude: number;
  longitude: number;
  speedKmh: number | null;
  /** Odometer reading (km) where the source recorded one; enables the Hermite speed profile. */
  odometerKm?: number | null;
}

export interface CameraPass {
  cameraId: string;
  name: string;
  city: string;
  at: number;
  latitude: number;
  longitude: number;
  speedKmh: number;
  limitKmh: number | null;
  exceeded: boolean;
}

const PASS_RADIUS_M = 75;
const DEDUPE_RADIUS_M = 100;

/** Flat metre frame around a reference point (accurate enough over these distances). */
function toXY(lat: number, lon: number, refLat: number, refLon: number) {
  return {
    x: (lon - refLon) * 111_320 * Math.cos((refLat * Math.PI) / 180),
    y: (lat - refLat) * 110_540,
  };
}

function distanceM(aLat: number, aLon: number, bLat: number, bLon: number): number {
  const p = toXY(aLat, aLon, aLat, aLon);
  const q = toXY(bLat, bLon, aLat, aLon);
  return Math.hypot(q.x - p.x, q.y - p.y);
}

interface ScoredPass extends CameraPass {
  distanceM: number;
}

/**
 * Speed at a path fraction `frac` along one segment. With odometer at both
 * ends, speed over time is the quadratic through the endpoint speeds whose
 * integral is the distance travelled (cubic Hermite in position): under
 * steady acceleration or braking this is exact, where linear-in-distance
 * can be out by ~8 km/h mid-segment. Any unusable odometer (missing,
 * reset, or wildly off the GPS chord) falls back to linear-in-distance.
 */
function segmentSpeedAt(
  a: CameraPoint,
  b: CameraPoint,
  frac: number,
  chordM: number,
): { speedKmh: number; timeFrac: number } {
  const v0 = a.speedKmh!;
  const v1 = b.speedKmh!;
  const fallback = { speedKmh: v0 + (v1 - v0) * frac, timeFrac: frac };

  const dtMs = b.at - a.at;
  const odo0 = a.odometerKm;
  const odo1 = b.odometerKm;
  if (odo0 == null || odo1 == null || dtMs <= 0 || chordM <= 0) return fallback;
  const distKm = odo1 - odo0;
  if (!(distKm > 0)) return fallback;
  const ratio = (distKm * 1000) / chordM;
  if (ratio < 0.6 || ratio > 1.8) return fallback;

  const meanKmh = distKm / (dtMs / 3_600_000);
  const k = 6 * (meanKmh - (v0 + v1) / 2);
  const speedAtTau = (tau: number) => v0 + (v1 - v0) * tau + k * tau * (1 - tau);
  // A profile dipping below zero means the odometer disagrees with the
  // speeds (reset, swapped samples): not ours to interpret.
  const vertexTau = (v1 - v0 + k) / (2 * k);
  const minSpeed = Math.min(v0, v1, vertexTau > 0 && vertexTau < 1 ? speedAtTau(vertexTau) : Infinity);
  if (minSpeed < 0) return fallback;

  const fracAtTau = (tau: number) =>
    (v0 * tau + ((v1 - v0) * tau * tau) / 2 + k * ((tau * tau) / 2 - (tau * tau * tau) / 3)) / meanKmh;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 48; i++) {
    const mid = (lo + hi) / 2;
    if (fracAtTau(mid) < frac) lo = mid;
    else hi = mid;
  }
  const tau = (lo + hi) / 2;
  return { speedKmh: Math.max(0, speedAtTau(tau)), timeFrac: tau };
}

/**
 * For each camera, find the route segment passing closest to it. A pass is
 * recorded when that distance is within PASS_RADIUS_M; speed and time are
 * interpolated at the projection point. Cameras at the same junction
 * (devices tens of metres apart) collapse into one pass per crossing.
 * Camera facing direction is ignored (see spec).
 */
export function cameraPasses(points: readonly CameraPoint[], cameras: readonly SpeedCamera[]): CameraPass[] {
  if (points.length === 0) return [];

  // A camera within PASS_RADIUS_M of a segment lies within this margin of
  // the points' bounding box; everything outside it cannot pass, so skip
  // the projection loop for those cameras (matters on list pages).
  let minLat = Infinity;
  let maxLat = -Infinity;
  let minLon = Infinity;
  let maxLon = -Infinity;
  for (const p of points) {
    if (p.latitude < minLat) minLat = p.latitude;
    if (p.latitude > maxLat) maxLat = p.latitude;
    if (p.longitude < minLon) minLon = p.longitude;
    if (p.longitude > maxLon) maxLon = p.longitude;
  }
  const marginDeg = 0.002;
  const nearby = cameras.filter(
    (c) =>
      c.lat >= minLat - marginDeg &&
      c.lat <= maxLat + marginDeg &&
      c.lon >= minLon - marginDeg &&
      c.lon <= maxLon + marginDeg,
  );

  const scored: ScoredPass[] = [];

  for (const cam of nearby) {
    let best: { t: number; dist: number; i: number; chordM: number } | null = null;
    for (let i = 0; i + 1 < points.length; i++) {
      const a = points[i]!;
      const b = points[i + 1]!;
      if (a.speedKmh === null || b.speedKmh === null) continue;
      const pa = toXY(a.latitude, a.longitude, cam.lat, cam.lon);
      const pb = toXY(b.latitude, b.longitude, cam.lat, cam.lon);
      const dx = pb.x - pa.x;
      const dy = pb.y - pa.y;
      const lenSq = dx * dx + dy * dy;
      const t = lenSq === 0 ? 0 : Math.min(1, Math.max(0, -(pa.x * dx + pa.y * dy) / lenSq));
      const dist = Math.hypot(pa.x + t * dx, pa.y + t * dy);
      if (best === null || dist < best.dist) best = { t, dist, i, chordM: Math.sqrt(lenSq) };
    }
    if (best === null || best.dist > PASS_RADIUS_M) continue;

    const a = points[best.i]!;
    const b = points[best.i + 1]!;
    const { speedKmh, timeFrac } = segmentSpeedAt(a, b, best.t, best.chordM);
    const threshold = cam.fineFromKmh ?? cam.limitKmh;
    scored.push({
      cameraId: cam.id,
      name: cam.name,
      city: cam.city,
      at: a.at + (b.at - a.at) * timeFrac,
      latitude: a.latitude + (b.latitude - a.latitude) * best.t,
      longitude: a.longitude + (b.longitude - a.longitude) * best.t,
      speedKmh,
      limitKmh: cam.limitKmh,
      exceeded: threshold !== null && speedKmh > threshold,
      distanceM: best.dist,
    });
  }

  // Closest camera wins a crossing; drop other passes at the same spot.
  const byCloseness = [...scored].sort((x, y) => x.distanceM - y.distanceM);
  const kept: ScoredPass[] = [];
  for (const pass of byCloseness) {
    const dup = kept.some((k) => distanceM(pass.latitude, pass.longitude, k.latitude, k.longitude) <= DEDUPE_RADIUS_M);
    if (!dup) kept.push(pass);
  }

  return kept.sort((x, y) => x.at - y.at).map(({ distanceM: _distanceM, ...pass }) => pass);
}
