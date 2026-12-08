import type { PeerFigureDto, PeerPointDto, PlaceMatchDto } from "@shared/api-types";
import type { SqlDatabase } from "../../platform/ports";

/**
 * Drives along the same route and charges at the same place: what the detail
 * pages hold one event up against.
 *
 * "The same place" is the geo-fence when the event was inside one — the owner
 * drew it to say "all of this is Home" — and otherwise anywhere within this
 * distance of where the car stood. A car parks a few spaces along from last
 * time, and GPS drifts on a driveway; a quarter of a kilometre absorbs both
 * without reaching the next street's charger, or the shop across the road.
 */
export const SAME_PLACE_RADIUS_M = 250;

/** The most past events a detail page's comparison table is sent. */
export const PEER_LIST_LIMIT = 50;

/**
 * The most past events a comparison is sent one by one, to draw: enough for
 * years of a weekly trip, and past it the dots of a 250-pixel chart only pile
 * onto each other.
 */
export const PEER_POINT_LIMIT = 200;

/** A latitude/longitude box, the cheap stand-in for a circle that SQL can test. */
export interface Box {
  latMin: number;
  latMax: number;
  lonMin: number;
  lonMax: number;
}

const METRES_PER_DEGREE = 111_320;

/**
 * The box that holds a circle of `radiusM` around a point. Its corners reach
 * about 40% further than the radius, which is well inside what "the same
 * place" can mean, and it saves SQLite a square root it may not have.
 */
export function boxAround(latitude: number, longitude: number, radiusM = SAME_PLACE_RADIUS_M): Box {
  const dLat = radiusM / METRES_PER_DEGREE;
  // Never divide by the cosine of a pole: past 89° the box is every longitude.
  const cos = Math.cos((Math.min(Math.abs(latitude), 89) * Math.PI) / 180);
  const dLon = radiusM / (METRES_PER_DEGREE * cos);
  return { latMin: latitude - dLat, latMax: latitude + dLat, lonMin: longitude - dLon, lonMax: longitude + dLon };
}

/**
 * Whether the position a row points at lies in the box. A lookup by the
 * position's own id for each candidate row rather than a range scan over
 * positions, which has no index on its coordinates and is the largest table.
 */
export function positionInBox(positionIdColumn: string, box: Box): { sql: string; params: number[] } {
  return {
    sql: `EXISTS (SELECT 1 FROM positions bp WHERE bp.id = ${positionIdColumn}
            AND bp.latitude BETWEEN ? AND ? AND bp.longitude BETWEEN ? AND ?)`,
    params: [box.latMin, box.latMax, box.lonMin, box.lonMax],
  };
}

/**
 * How one end of an event is matched, from what is known about it: its
 * geo-fence, else its position, else nothing — and with nothing, there is no
 * comparison to make.
 */
export function placeMatch(
  geofenceId: number | null,
  latitude: number | null,
  longitude: number | null,
): { match: PlaceMatchDto; geofenceId?: number; box?: Box } | null {
  if (geofenceId != null) return { match: { kind: "geofence", geofenceId }, geofenceId };
  if (latitude != null && longitude != null) {
    return { match: { kind: "nearby", radiusM: SAME_PLACE_RADIUS_M }, box: boxAround(latitude, longitude) };
  }
  return null;
}

/**
 * One figure to compare. `row` is its value for a single event, as SQL over the
 * event's table; `average`, when given, replaces the plain mean of `row` — a
 * rate over several events is the total of one thing over the total of the
 * other, not the mean of each event's rate, which lets a two-minute shunt weigh
 * as much as an hour on the motorway.
 */
export interface PeerMetric<K extends string> {
  key: K;
  row: string;
  average?: string;
}

/**
 * This event's figures and the others', side by side. `from` is the table with
 * its joins, `where` picks the others (never including this one), and every
 * figure is computed by the same SQL for both, so "this drive" and "the
 * average" cannot drift apart in what they mean.
 */
export async function compareFigures<K extends string>(
  db: SqlDatabase,
  opts: {
    from: string;
    idColumn: string;
    dateColumn: string;
    id: number;
    where: { sql: string; params: (string | number)[] };
    metrics: PeerMetric<K>[];
  },
): Promise<{
  count: number;
  firstAt: number | null;
  lastAt: number | null;
  at: number | null;
  figures: Record<K, PeerFigureDto>;
  peers: PeerPointDto<K>[];
}> {
  const { metrics } = opts;
  const perRow = metrics.map((m, i) => `${m.row} AS m${i}`).join(", ");
  const current = await db
    .prepare(`SELECT ${opts.dateColumn} AS at, ${perRow} FROM ${opts.from} WHERE ${opts.idColumn} = ?`)
    .bind(opts.id)
    .first<Record<string, number | null>>();
  const values = metrics.map((_, i) => current?.[`m${i}`] ?? null);

  // TOTAL rather than SUM for the "below" and "above" counts: it is 0.0, not NULL, over no rows.
  const columns = metrics
    .map(
      (m, i) =>
        `COUNT(${m.row}) AS m${i}_n, ${m.average ?? `AVG(${m.row})`} AS m${i}_avg, ` +
        `MIN(${m.row}) AS m${i}_min, MAX(${m.row}) AS m${i}_max, TOTAL(${m.row} < ?) AS m${i}_below, TOTAL(${m.row} > ?) AS m${i}_above`,
    )
    .join(",\n ");
  const row = await db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(${opts.dateColumn}) AS first_at, MAX(${opts.dateColumn}) AS last_at,
       ${columns}
       FROM ${opts.from} WHERE ${opts.where.sql}`,
    )
    // The comparison values come first, twice each: their placeholders sit in the SELECT list.
    .bind(...values.flatMap((value) => [value, value]), ...opts.where.params)
    .first<Record<string, number | null>>();

  const figures = {} as Record<K, PeerFigureDto>;
  metrics.forEach((m, i) => {
    const value = values[i] ?? null;
    figures[m.key] = {
      value,
      average: row?.[`m${i}_avg`] ?? null,
      min: row?.[`m${i}_min`] ?? null,
      max: row?.[`m${i}_max`] ?? null,
      count: row?.[`m${i}_n`] ?? 0,
      below: value == null ? null : (row?.[`m${i}_below`] ?? 0),
      above: value == null ? null : (row?.[`m${i}_above`] ?? 0),
    };
  });

  // The others themselves, by the same expressions as the summary above, so a
  // dot can never sit outside the lowest and highest it is drawn between.
  const rows = await db
    .prepare(
      `SELECT ${opts.idColumn} AS id, ${opts.dateColumn} AS at, ${perRow}
       FROM ${opts.from} WHERE ${opts.where.sql}
       ORDER BY ${opts.dateColumn} DESC, ${opts.idColumn} DESC LIMIT ?`,
    )
    .bind(...opts.where.params, PEER_POINT_LIMIT)
    .all<Record<string, number | null>>();
  const peers = rows.results
    .map((peer) => {
      const point = {} as Record<K, number | null>;
      metrics.forEach((m, i) => (point[m.key] = peer[`m${i}`] ?? null));
      return { id: peer.id!, at: peer.at!, figures: point };
    })
    .reverse();

  return {
    count: row?.count ?? 0,
    firstAt: row?.first_at ?? null,
    lastAt: row?.last_at ?? null,
    at: current?.at ?? null,
    figures,
    peers,
  };
}
