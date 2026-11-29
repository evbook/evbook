import { findGeofence, type GeofenceLike } from "@shared/geofence";
import type { SqlDatabase, SqlStatement } from "../platform/ports";
import { markStale } from "./pricing";

/**
 * Which place each drive end and charging session is in, kept in step with the
 * places themselves.
 *
 * A change to where the places are — one added, moved or deleted — moves
 * `settings.geofences_rematch` on in the same batch (`queueRematch`), and
 * `rematchIfQueued` matches everything again and sets it back to 0. The
 * re-match writes in chunks after the edit has committed, so one that fails
 * part way is not lost: the edit's retry, or the next cron run, finishes it.
 * Only the value it started from is cleared, so an edit that lands while it
 * runs gets a run of its own.
 */

/** The statement that queues a re-match: batch it with the change to the places. */
export function queueRematch(db: SqlDatabase): SqlStatement {
  return db.prepare("UPDATE settings SET geofences_rematch = geofences_rematch + 1 WHERE id = 1");
}

/** Re-matches if a change to the places is still waiting for it. Returns whether it ran. */
export async function rematchIfQueued(db: SqlDatabase): Promise<boolean> {
  const row = await db
    .prepare("SELECT geofences_rematch AS queued FROM settings WHERE id = 1")
    .first<{ queued: number }>();
  const queued = row?.queued ?? 0;
  if (queued === 0) return false;
  await reapplyGeofences(db);
  await db
    .prepare("UPDATE settings SET geofences_rematch = 0 WHERE id = 1 AND geofences_rematch = ?")
    .bind(queued)
    .run();
  return true;
}

async function allGeofences(db: SqlDatabase): Promise<GeofenceLike[]> {
  const rows = await db.prepare("SELECT id, latitude, longitude, radius FROM geofences").all<GeofenceLike>();
  return rows.results;
}

/**
 * Re-match every drive endpoint and charging session against the current set of
 * geofences. TeslaMate does this with raw SQL per affected circle; recomputing
 * the affected rows in TypeScript is clearer and geofence counts are tiny. Only
 * the rows whose match changed are written.
 *
 * A session that lands in a different place (or none) is queued for repricing:
 * it now falls under another tariff.
 */
async function reapplyGeofences(db: SqlDatabase): Promise<void> {
  const geofences = await allGeofences(db);

  const drives = await db
    .prepare(
      "SELECT d.id, d.start_geofence_id, d.end_geofence_id, sp.latitude AS s_lat, sp.longitude AS s_lon, " +
        "ep.latitude AS e_lat, ep.longitude AS e_lon " +
        "FROM drives d LEFT JOIN positions sp ON sp.id = d.start_position_id " +
        "LEFT JOIN positions ep ON ep.id = d.end_position_id",
    )
    .all<{
      id: number;
      start_geofence_id: number | null;
      end_geofence_id: number | null;
      s_lat: number | null;
      s_lon: number | null;
      e_lat: number | null;
      e_lon: number | null;
    }>();

  const statements: SqlStatement[] = [];
  for (const drive of drives.results) {
    const start = findGeofence({ latitude: drive.s_lat, longitude: drive.s_lon }, geofences)?.id ?? null;
    const end = findGeofence({ latitude: drive.e_lat, longitude: drive.e_lon }, geofences)?.id ?? null;
    if (start === drive.start_geofence_id && end === drive.end_geofence_id) continue;
    statements.push(
      db
        .prepare("UPDATE drives SET start_geofence_id = ?, end_geofence_id = ? WHERE id = ?")
        .bind(start, end, drive.id),
    );
  }

  const sessions = await db
    .prepare(
      "SELECT cp.id, cp.geofence_id, p.latitude, p.longitude FROM charging_processes cp " +
        "LEFT JOIN positions p ON p.id = cp.position_id",
    )
    .all<{ id: number; geofence_id: number | null; latitude: number | null; longitude: number | null }>();

  for (const session of sessions.results) {
    const match = findGeofence(session, geofences)?.id ?? null;
    if (match === session.geofence_id) continue;
    statements.push(
      db
        .prepare(
          "UPDATE charging_processes SET geofence_id = ?, " +
            "cost_stale = CASE WHEN end_date_at IS NOT NULL AND (cost_source IS NULL OR cost_source <> 'manual') " +
            "THEN 1 ELSE cost_stale END WHERE id = ?",
        )
        .bind(match, session.id),
    );
  }

  // D1 batches are atomic, but must be chunked to stay within statement limits.
  // A session moving place is a price input changing: each chunk moves the
  // pricing revision on with it (db/pricing.ts).
  for (let i = 0; i < statements.length; i += 50) {
    await markStale(db, ...statements.slice(i, i + 50));
  }
}
