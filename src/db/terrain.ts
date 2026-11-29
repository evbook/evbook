import {
  MAX_BATCH,
  keyOf,
  keyToCoordinate,
  lookupElevations,
  terrainKey,
  type TerrainKey,
} from "../core/geo/elevation";
import type { SqlDatabase } from "../platform/ports";

/**
 * Elevation for the write layer: a closed drive's positions get their height
 * from the `terrain` cache, filled from the elevation service as needed.
 * `Repo.enrichElevations` is the entry point, and the import overrides it.
 */

/**
 * Rows per D1 statement or batch. The terrain lookup binds two parameters per
 * row, so this keeps the widest of these queries inside D1's bound-parameter
 * ceiling with room to spare.
 */
const D1_BATCH = 50;

/**
 * What one drive close may spend on terrain lookups. Driving is polled every
 * 2.5 s, so a day's road trip is thousands of distinct coordinates, and the
 * lookups run inside the Durable Object that is closing the drive — where a
 * terrain service that has stopped answering would otherwise hold the close open
 * for its timeout, once per batch, for as long as the coordinates last.
 *
 * Hitting either bound leaves the rest of the drive without elevation rather
 * than delaying the close. The coordinates that did resolve are still written and
 * still cached, so driving the same road again picks up where this left off.
 */
const ELEVATION_MAX_REQUESTS = 40;
const ELEVATION_BUDGET_MS = 20_000;

/**
 * Fill in `elevation` for a drive's positions from the terrain cache, asking
 * the elevation service only about coordinates nothing has asked about before.
 *
 * Best-effort, like geocoding: a drive whose lookup fails keeps null
 * elevations and simply has no elevation chart.
 */
export async function enrichDriveElevations(
  db: SqlDatabase,
  driveId: number,
  /** Fixture terrain service for local runs; empty or omitted means real Open-Meteo. */
  baseUrl?: string,
): Promise<{ filled: number; requests: number; skipped: number }> {
  const points = await db
    .prepare(
      "SELECT id, latitude, longitude FROM positions " +
        "WHERE drive_id = ? AND elevation IS NULL AND latitude IS NOT NULL AND longitude IS NOT NULL",
    )
    .bind(driveId)
    .all<{ id: number; latitude: number; longitude: number }>();
  if (points.results.length === 0) return { filled: 0, requests: 0, skipped: 0 };

  const wanted = new Map<string, TerrainKey>();
  for (const point of points.results) {
    const key = terrainKey(point.latitude, point.longitude);
    wanted.set(keyOf(key), key);
  }

  const { heights, requests, skipped } = await terrainFor(db, [...wanted.values()], baseUrl);

  // One statement per position rather than a join: the cache is keyed on a
  // rounded coordinate, and doing that rounding in SQL would have to match
  // terrainKey exactly forever.
  const updates = points.results
    .map((point) => ({ point, height: heights.get(keyOf(terrainKey(point.latitude, point.longitude))) }))
    .filter((row): row is { point: typeof row.point; height: number } => typeof row.height === "number");

  for (let i = 0; i < updates.length; i += D1_BATCH) {
    await db.batch(
      updates
        .slice(i, i + D1_BATCH)
        .map((row) => db.prepare("UPDATE positions SET elevation = ? WHERE id = ?").bind(row.height, row.point.id)),
    );
  }

  return { filled: updates.length, requests, skipped };
}

/**
 * Heights for a set of terrain keys, cache first. Keys the cache already holds
 * — including ones it holds as unanswerable — never go out over the network.
 *
 * `skipped` counts coordinates left unasked because this drive ran out of its
 * request or time budget. Cache hits are free and never count against either.
 */
async function terrainFor(
  db: SqlDatabase,
  keys: readonly TerrainKey[],
  baseUrl: string | undefined,
): Promise<{ heights: Map<string, number | null>; requests: number; skipped: number }> {
  const heights = new Map<string, number | null>();
  const missing: TerrainKey[] = [];

  for (let i = 0; i < keys.length; i += D1_BATCH) {
    const chunk = keys.slice(i, i + D1_BATCH);
    const rows = await db
      .prepare(
        "SELECT lat_e4, lon_e4, elevation FROM terrain WHERE (lat_e4, lon_e4) IN " +
          `(VALUES ${chunk.map(() => "(?, ?)").join(", ")})`,
      )
      .bind(...chunk.flatMap((key) => [key.latE4, key.lonE4]))
      .all<{ lat_e4: number; lon_e4: number; elevation: number | null }>();
    for (const row of rows.results) {
      heights.set(keyOf({ latE4: row.lat_e4, lonE4: row.lon_e4 }), row.elevation);
    }
  }

  for (const key of keys) if (!heights.has(keyOf(key))) missing.push(key);

  let requests = 0;
  let skipped = 0;
  const now = Date.now();
  const deadline = now + ELEVATION_BUDGET_MS;
  for (let i = 0; i < missing.length; i += MAX_BATCH) {
    const chunk = missing.slice(i, i + MAX_BATCH);
    if (requests >= ELEVATION_MAX_REQUESTS || Date.now() >= deadline) {
      skipped += missing.length - i;
      break;
    }
    const answers = await lookupElevations(chunk.map(keyToCoordinate), baseUrl);
    requests++;
    // A failed batch is left out of the cache entirely, so the next drive over
    // this road tries again. Only an answer gets remembered.
    if (answers === null) continue;
    await db.batch(
      chunk.map((key, index) =>
        db
          .prepare("INSERT OR REPLACE INTO terrain (lat_e4, lon_e4, elevation, fetched_at) VALUES (?, ?, ?, ?)")
          .bind(key.latE4, key.lonE4, answers[index] ?? null, now),
      ),
    );
    chunk.forEach((key, index) => heights.set(keyOf(key), answers[index] ?? null));
  }

  return { heights, requests, skipped };
}
