/** Distance and place matching for points with a latitude and longitude. */

export interface GeofenceLike {
  id: number;
  latitude: number;
  longitude: number;
  /** Metres. */
  radius: number;
}

export interface Point {
  latitude: number | null;
  longitude: number | null;
}

/** Mean Earth radius, metres. */
export const EARTH_RADIUS_M = 6_371_008.8;

const RAD = Math.PI / 180;

/**
 * Great-circle (haversine) distance in metres between two points given in
 * degrees, on a sphere of the mean Earth radius. Exactly 0 for identical points;
 * correct across the ±180° meridian (the formula only sees the longitude
 * difference through its sine).
 */
export function haversineMeters(latA: number, lonA: number, latB: number, lonB: number): number {
  if (latA === latB && lonA === lonB) return 0;
  const dLat = (latB - latA) * RAD;
  const dLon = (lonB - lonA) * RAD;
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(latA * RAD) * Math.cos(latB * RAD) * Math.sin(dLon / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

/**
 * A latitude/longitude window that contains every point within `radiusM` metres,
 * for an SQL pre-filter. The latitude half-height is the arc of `radiusM` along
 * a meridian; the longitude half-width is that arc divided by the cosine of the
 * latitude nearest the pole that the box reaches, so it holds the radius on every
 * row of the box, and is 180° wherever the box touches a pole. The edges are not
 * wrapped: they may run past ±90° and ±180°.
 */
export function boundingBox(
  latitude: number,
  longitude: number,
  radiusM: number,
): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  const dLat = radiusM / EARTH_RADIUS_M / RAD;
  const poleward = Math.min(90, Math.abs(latitude) + dLat);
  const cos = Math.cos(poleward * RAD);
  // A degree of longitude shrinks to nothing at a pole; past a hair of it the
  // window spans every meridian.
  const dLon = cos < 1e-9 ? 180 : Math.min(180, dLat / cos);
  return {
    minLat: latitude - dLat,
    maxLat: latitude + dLat,
    minLon: longitude - dLon,
    maxLon: longitude + dLon,
  };
}

/**
 * The place the point lies in, or null. A point is inside a place when its
 * distance to the centre is strictly less than the radius; inside several, the
 * nearest centre wins, and of two at exactly the same distance the earlier one
 * in the list. A point lacking a coordinate is in no place. No longitude
 * pre-filter, so a place straddling ±180° matches from both sides.
 */
export function findGeofence<T extends GeofenceLike>(point: Point, places: readonly T[]): T | null {
  const { latitude, longitude } = point;
  if (latitude == null || longitude == null) return null;
  let best: T | null = null;
  let bestDistance = Infinity;
  for (const place of places) {
    const d = haversineMeters(latitude, longitude, place.latitude, place.longitude);
    if (d < place.radius && d < bestDistance) {
      best = place;
      bestDistance = d;
    }
  }
  return best;
}
