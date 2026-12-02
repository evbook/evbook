import { MAX_PER_RUN, PacedRepo } from "./repair";
import type { SqlDatabase } from "../platform/ports";

/**
 * Backfills addresses that reverse geocoding could not resolve when the drive
 * or charge was recorded. Runs on
 * the cron trigger and is deliberately slow: Nominatim asks for at most one
 * request per second.
 */

/**
 * How long a row the geocoder could not answer for waits before it is asked
 * again. Long enough that a point with no answer at all costs a few requests a
 * day, short enough that one asked during an outage is repaired the same day.
 */
export const ADDRESS_RETRY_MS = 6 * 3_600_000;

/**
 * Finished drives with an end still missing an address that has a point to ask
 * about. Rows never asked first, then the ones asked longest ago; newest first
 * among equals.
 *
 * The first two conditions are `drives_missing_address`'s own, written as the
 * migration writes them: SQLite only takes a partial index when the query
 * visibly implies its condition, and the ORDER BY is the index's column order,
 * so the rows come off it already sorted. The position checks are per-row
 * lookups by primary key, which keeps them from reordering the plan.
 *
 * ?1 is the retry cutoff, ?2 the limit. Exported for the query-plan spec.
 */
export const DRIVES_TO_REPAIR_SQL =
  "SELECT d.id, d.car_id, d.start_address_id, d.end_address_id, " +
  "  sp.latitude AS start_latitude, sp.longitude AS start_longitude, " +
  "  ep.latitude AS end_latitude, ep.longitude AS end_longitude " +
  "FROM drives d " +
  "LEFT JOIN positions sp ON sp.id = d.start_position_id " +
  "LEFT JOIN positions ep ON ep.id = d.end_position_id " +
  "WHERE d.end_date_at IS NOT NULL AND (d.start_address_id IS NULL OR d.end_address_id IS NULL) " +
  "  AND (d.address_tried_at IS NULL OR d.address_tried_at < ?1) " +
  "  AND ((d.start_address_id IS NULL AND sp.latitude IS NOT NULL) " +
  "    OR (d.end_address_id IS NULL AND ep.latitude IS NOT NULL)) " +
  "ORDER BY d.address_tried_at, d.start_date_at DESC LIMIT ?2";

/** Charging sessions with no address and a point to ask about, finished or not. Same order and parameters. */
export const SESSIONS_TO_REPAIR_SQL =
  "SELECT cp.id, cp.car_id, p.latitude, p.longitude " +
  "FROM charging_processes cp " +
  "LEFT JOIN positions p ON p.id = cp.position_id " +
  "WHERE cp.address_id IS NULL " +
  "  AND (cp.address_tried_at IS NULL OR cp.address_tried_at < ?1) " +
  "  AND p.latitude IS NOT NULL " +
  "ORDER BY cp.address_tried_at, cp.start_date_at DESC LIMIT ?2";

interface DriveRow {
  id: number;
  car_id: number;
  start_address_id: number | null;
  end_address_id: number | null;
  start_latitude: number | null;
  start_longitude: number | null;
  end_latitude: number | null;
  end_longitude: number | null;
}

interface SessionRow {
  id: number;
  car_id: number;
  latitude: number;
  longitude: number | null;
}

/**
 * Resolve addresses for drives and charges recorded without one, a few per run.
 *
 * Every row asked about is stamped with `now` whether or not an answer came
 * back, so a point the geocoder cannot answer for (the open sea) waits
 * `ADDRESS_RETRY_MS` behind everything else instead of taking every run's
 * budget. An answer is only written where the column is still empty: whatever
 * another writer put there meanwhile wins.
 *
 * Every request is paced by `PacedRepo`, against every other sweep's requests
 * too. Returns how many rows got an address in this run.
 */
export async function repairMissingAddresses(
  db: SqlDatabase,
  geocoderBaseUrl?: string,
  now = Date.now(),
): Promise<{ repaired: number }> {
  const cutoff = now - ADDRESS_RETRY_MS;
  const drives = await db.prepare(DRIVES_TO_REPAIR_SQL).bind(cutoff, MAX_PER_RUN).all<DriveRow>();
  const sessions = await db.prepare(SESSIONS_TO_REPAIR_SQL).bind(cutoff, MAX_PER_RUN).all<SessionRow>();

  // One answer per point per run: a drive that starts and ends where it began,
  // or a charge where the drive ended, is one question, not two.
  const answers = new Map<string, Promise<number | null>>();
  const resolve = (carId: number, latitude: number, longitude: number | null): Promise<number | null> => {
    const key = `${latitude},${longitude}`;
    let answer = answers.get(key);
    if (!answer) {
      answer = new PacedRepo(db, carId, geocoderBaseUrl).resolveAddress(latitude, longitude);
      answers.set(key, answer);
    }
    return answer;
  };

  let repaired = 0;

  for (const drive of drives.results) {
    try {
      const start =
        drive.start_address_id == null && drive.start_latitude != null
          ? await resolve(drive.car_id, drive.start_latitude, drive.start_longitude)
          : null;
      const end =
        drive.end_address_id == null && drive.end_latitude != null
          ? await resolve(drive.car_id, drive.end_latitude, drive.end_longitude)
          : null;
      await db
        .prepare(
          "UPDATE drives SET start_address_id = COALESCE(start_address_id, ?), " +
            "end_address_id = COALESCE(end_address_id, ?), address_tried_at = ? WHERE id = ?",
        )
        .bind(start, end, now, drive.id)
        .run();
      if (start != null || end != null) repaired++;
    } catch (error) {
      // One row's failure is not the run's: the rest still get their turn, and
      // this one is picked again next run (unstamped, it stays at the front).
      console.warn(`address repair: drive ${drive.id} failed`, error);
    }
  }

  for (const session of sessions.results) {
    try {
      const address = await resolve(session.car_id, session.latitude, session.longitude);
      await db
        .prepare(
          "UPDATE charging_processes SET address_id = COALESCE(address_id, ?), address_tried_at = ? WHERE id = ?",
        )
        .bind(address, now, session.id)
        .run();
      if (address != null) repaired++;
    } catch (error) {
      console.warn(`address repair: charging session ${session.id} failed`, error);
    }
  }

  return { repaired };
}
