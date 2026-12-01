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

/** Resolve addresses for drives and charges recorded without one, a few per run. */
export async function repairMissingAddresses(
  _db: SqlDatabase,
  _geocoderBaseUrl?: string,
  _now = Date.now(),
): Promise<{ repaired: number }> {
  throw new Error("clean-room: not implemented");
}
