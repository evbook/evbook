import { MAX_PER_RUN, PacedRepo } from "./repair";
import type { SqlDatabase } from "../platform/ports";

/**
 * Backfills addresses that reverse geocoding could not resolve when the drive
 * or charge was recorded — the equivalent of TeslaMate's Repair worker. Runs on
 * the cron trigger and is deliberately slow: Nominatim asks for at most one
 * request per second.
 */

/**
 * How long a row the geocoder could not answer for waits before it is asked
 * again. Long enough that a point with no answer at all costs a few requests a
 * day, short enough that one asked during an outage is repaired the same day.
 */
export const ADDRESS_RETRY_MS = 6 * 3_600_000;

export async function repairMissingAddresses(
  db: SqlDatabase,
  geocoderBaseUrl?: string,
  now = Date.now(),
): Promise<{ repaired: number }> {
  let repaired = 0;
  // Rows never asked first (NULL sorts first), newest first; then the ones asked
  // longest ago. A row the geocoder has no answer for is stamped and waits, so
  // it cannot hold the budget against every older row (0019).
  const retryBefore = now - ADDRESS_RETRY_MS;

  const drives = await db
    .prepare(
      "SELECT d.id, d.car_id, d.start_address_id, d.end_address_id, " +
        "sp.latitude AS s_lat, sp.longitude AS s_lon, ep.latitude AS e_lat, ep.longitude AS e_lon " +
        "FROM drives d " +
        "LEFT JOIN positions sp ON sp.id = d.start_position_id " +
        "LEFT JOIN positions ep ON ep.id = d.end_position_id " +
        "WHERE d.end_date_at IS NOT NULL " +
        // Redundant given the two-sided check below, but stated on its own it
        // matches drives_missing_address (0019) word for word, which is what
        // lets the planner use that index instead of walking every drive.
        "  AND (d.start_address_id IS NULL OR d.end_address_id IS NULL) " +
        "  AND (d.address_tried_at IS NULL OR d.address_tried_at < ?1) " +
        "  AND ((d.start_address_id IS NULL AND sp.latitude IS NOT NULL) " +
        "    OR (d.end_address_id IS NULL AND ep.latitude IS NOT NULL)) " +
        "ORDER BY d.address_tried_at, d.start_date_at DESC LIMIT ?2",
    )
    .bind(retryBefore, MAX_PER_RUN)
    .all<{
      id: number;
      car_id: number;
      start_address_id: number | null;
      end_address_id: number | null;
      s_lat: number | null;
      s_lon: number | null;
      e_lat: number | null;
      e_lon: number | null;
    }>();

  for (const drive of drives.results) {
    const repo = new PacedRepo(db, drive.car_id, geocoderBaseUrl);
    let startId = drive.start_address_id;
    let endId = drive.end_address_id;

    if (startId == null && drive.s_lat != null) {
      startId = await repo.resolveAddress(drive.s_lat, drive.s_lon);
    }
    if (endId == null && drive.e_lat != null) {
      endId = await repo.resolveAddress(drive.e_lat, drive.e_lon);
    }
    // Stamped whether or not it worked: a repaired row has left the sweep, and
    // one still missing an end waits its turn. COALESCE keeps an address another
    // writer (a re-close) gave the row while the geocoder was being asked.
    await db
      .prepare(
        "UPDATE drives SET start_address_id = COALESCE(start_address_id, ?), " +
          "end_address_id = COALESCE(end_address_id, ?), address_tried_at = ? WHERE id = ?",
      )
      .bind(startId, endId, now, drive.id)
      .run();
    if (startId !== drive.start_address_id || endId !== drive.end_address_id) repaired++;
  }

  const sessions = await db
    .prepare(
      "SELECT cp.id, cp.car_id, p.latitude, p.longitude FROM charging_processes cp " +
        "LEFT JOIN positions p ON p.id = cp.position_id " +
        "WHERE cp.address_id IS NULL AND p.latitude IS NOT NULL " +
        "  AND (cp.address_tried_at IS NULL OR cp.address_tried_at < ?1) " +
        "ORDER BY cp.address_tried_at, cp.start_date_at DESC LIMIT ?2",
    )
    .bind(retryBefore, MAX_PER_RUN)
    .all<{ id: number; car_id: number; latitude: number; longitude: number }>();

  for (const session of sessions.results) {
    const addressId = await new PacedRepo(db, session.car_id, geocoderBaseUrl).resolveAddress(
      session.latitude,
      session.longitude,
    );
    await db
      .prepare("UPDATE charging_processes SET address_id = COALESCE(address_id, ?), address_tried_at = ? WHERE id = ?")
      .bind(addressId, now, session.id)
      .run();
    if (addressId != null) repaired++;
  }

  return { repaired };
}
