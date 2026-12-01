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

/** Distance in metres between two points on the Earth's surface. */
export function haversineMeters(_latA: number, _lonA: number, _latB: number, _lonB: number): number {
  throw new Error("clean-room: not implemented");
}

/** A latitude/longitude window that contains every point within `radiusM` metres. */
export function boundingBox(
  _latitude: number,
  _longitude: number,
  _radiusM: number,
): { minLat: number; maxLat: number; minLon: number; maxLon: number } {
  throw new Error("clean-room: not implemented");
}

/** The place the point lies in, or null. */
export function findGeofence(_point: Point, _places: GeofenceLike[]): GeofenceLike | null {
  throw new Error("clean-room: not implemented");
}
