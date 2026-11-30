import { geocodeAddress } from "./geocode";
import { estimateDriveOrigin, WAKE_WINDOW_MS } from "../core/driveOrigin";
import { abandoned, STALE_MS } from "./queries/dataHealth";
import { Repo } from "./repo";
import type { SqlDatabase } from "../platform/ports";

/**
 * Backfills addresses that reverse geocoding could not resolve when the drive
 * or charge was recorded — the equivalent of TeslaMate's Repair worker. Runs on
 * the cron trigger and is deliberately slow: Nominatim asks for at most one
 * request per second.
 */

const MAX_PER_RUN = 8;

/**
 * The gap kept between geocoding requests: Nominatim asks for at most one a
 * second. A setting rather than a constant only so the specs need not sleep.
 */
export const geocodePacing = { throttleMs: 1_200 };

/**
 * Spaces every geocoding request the sweeps make, not every point: resolving one
 * point can cost two requests (the address and the POI), and closing a drive
 * two points. Shared by every instance, as the sweeps make one per car or row.
 */
class PacedRepo extends Repo {
  private static lastRequestAt = 0;
  /** Whether the last lookup's POI layer answered; false after a rate-limited one. */
  poiAnswered = true;

  /** Records whether the POI layer answered, which the POI sweep needs before retiring a row. */
  async resolveWithPoi(latitude: number, longitude: number): Promise<{ id: number | null; poiAnswered: boolean }> {
    this.poiAnswered = true;
    const id = await geocodeAddress(this.db, latitude, longitude, {
      baseUrl: this.geocoderBaseUrl,
      beforeRequest: () => this.beforeGeocodeRequest(),
      poiAnswered: (answered) => (this.poiAnswered = answered),
    });
    return { id, poiAnswered: this.poiAnswered };
  }

  protected override async beforeGeocodeRequest(): Promise<void> {
    const wait = PacedRepo.lastRequestAt + geocodePacing.throttleMs - Date.now();
    // Not `scheduler.wait`: that global is workerd/Node-22+ only, and this module
    // must run on every provider.
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    PacedRepo.lastRequestAt = Date.now();
  }
}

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

/**
 * Ask the POI layer about places that were geocoded before it was being asked,
 * and that came back naming nothing finer than their town.
 *
 * These are the rows that read as a bare town — or, before 0011 normalised the
 * empty strings Nominatim sends, as a dash. `resolveAddress` handles new points
 * itself; this is only for the backlog, and once a row is marked it is never
 * asked about again however the question went.
 *
 * Relinking is per endpoint, against that endpoint's *own* coordinates, never the
 * address row's. One nameless road is shared by every stop along it, and the
 * whole point of a radius is that it decides one stop at a time.
 */
export async function repairMissingPois(
  db: SqlDatabase,
  geocoderBaseUrl?: string,
): Promise<{ checked: number; named: number }> {
  const rows = await db
    .prepare(
      "SELECT id FROM addresses " +
        "WHERE poi_checked_at IS NULL AND poi_category IS NULL " +
        // Nothing finer than a town: no street, and no name of its own. A row
        // that already says "Torstraße 1" is not what this is for.
        "  AND NULLIF(TRIM(COALESCE(road, '')), '') IS NULL " +
        "  AND NULLIF(TRIM(COALESCE(name, '')), '') IS NULL " +
        "ORDER BY id LIMIT ?",
    )
    .bind(MAX_PER_RUN)
    .all<{ id: number }>();

  let checked = 0;
  let named = 0;
  for (const row of rows.results) {
    const sites = await endpointsAt(db, row.id);
    let answered = sites.length > 0;
    // One lookup per place, not per visit: a town everybody parks in can carry
    // hundreds of drive ends at a handful of spots, each paced a second apart.
    const asked = new Map<string, { id: number | null; poiAnswered: boolean }>();

    for (const site of sites) {
      const spot = `${site.latitude.toFixed(4)},${site.longitude.toFixed(4)}`;
      let result = asked.get(spot);
      if (!result) {
        result = await new PacedRepo(db, site.carId, geocoderBaseUrl).resolveWithPoi(site.latitude, site.longitude);
        asked.set(spot, result);
      }
      // A point the geocoder would not answer for at all, or whose POI lookup
      // was rate-limited: leave the row unmarked so a later sweep tries again.
      // A limited minute must not spend the backlog, nor retire a row unasked.
      if (result.id == null || !result.poiAnswered) {
        answered = false;
        continue;
      }
      if (result.id === row.id) continue;
      await db.prepare(`UPDATE ${site.table} SET ${site.column} = ? WHERE id = ?`).bind(result.id, site.id).run();
      named++;
    }

    // Marked only once every endpoint on it got a real answer. A row nothing
    // points at any more is marked too — there is no coordinate left to ask
    // about, so leaving it would make the sweep loop on it forever.
    if (answered || sites.length === 0) {
      await db.prepare("UPDATE addresses SET poi_checked_at = ? WHERE id = ?").bind(Date.now(), row.id).run();
      checked++;
    }
  }

  return { checked, named };
}

/** At most this many closed per run: each one aggregates, geocodes and re-derives. */
const MAX_SESSIONS_PER_RUN = 4;

interface AbandonedRow {
  tbl: "drives" | "charging_processes" | "updates";
  id: number;
  car_id: number;
  start_at: number;
  version: string | null;
}

/**
 * Give an end to the spans nothing else ever will.
 *
 * A Worker evicted mid-drive, a stopped import or an upgrade landing between two
 * polls all leave a row with a start and no end, and the state machine that would
 * have closed it has moved on. The Diagnostics card has always *reported* these;
 * nothing closed them, so they accumulated, and because the History band draws
 * driving and charging over the sleep states beneath them, one abandoned drive
 * went on painting itself over every day since — hiding real charges behind a
 * months-long drive that lasted seven minutes.
 *
 * The rule for "abandoned" is `queries/dataHealth`'s, because the card and the
 * sweep disagreeing about it would be the worst of both: something newer in the
 * *same* table, or no sample for longer than anything real goes without one. A
 * live drive or charge is the newest of its kind and still sampled, so it is
 * never touched, however long it has run.
 *
 * Each row is closed the way the state machine would have closed it, from the
 * samples it did record — never at `now`, which would turn a fifteen-minute
 * charge from last summer into an eleven-month one.
 */
export async function closeAbandonedSessions(
  db: SqlDatabase,
  geocoderBaseUrl?: string,
  now = Date.now(),
): Promise<{ closed: number }> {
  /** Open, and either superseded in its own table or silent longer than anything live. */
  const branch = (table: string, alias: string, version: string) =>
    `SELECT '${table}' AS tbl, ${alias}.id AS id, ${alias}.car_id AS car_id,
            ${alias}.start_date_at AS start_at, ${version} AS version
     FROM ${table} ${alias}
     WHERE ${abandoned(table, alias)}`;

  const rows = await db
    .prepare(
      `SELECT * FROM (${[
        branch("drives", "d", "NULL"),
        branch("charging_processes", "cp", "NULL"),
        branch("updates", "up", "up.version"),
      ].join(" UNION ALL ")}) ORDER BY start_at LIMIT ?2`,
    )
    .bind(now - STALE_MS, MAX_SESSIONS_PER_RUN)
    .all<AbandonedRow>();

  let closed = 0;
  for (const row of rows.results) {
    const repo = new PacedRepo(db, row.car_id, geocoderBaseUrl);
    switch (row.tbl) {
      case "drives":
        // Ends at its last position, or is deleted if it never got two of them.
        await repo.closeDrive(row.id);
        break;
      case "charging_processes": {
        const samples = await db
          .prepare("SELECT COUNT(*) AS n FROM charges WHERE charging_process_id = ?")
          .bind(row.id)
          .first<{ n: number }>();
        // With samples this ends at the last one and derives energy and cost as
        // usual. Without any, there is nothing to aggregate and nothing to date
        // it by, so it collapses to the instant it opened: an empty span the band
        // cannot draw, still listed on the timeline as a charge that logged nothing.
        if ((samples?.n ?? 0) > 0) await repo.completeChargingProcess(row.id);
        else await closeAtStart(db, "charging_processes", row.id);
        break;
      }
      case "updates":
        // An install we saw start and never saw finish. Its end is unknowable, so
        // it gets its own start rather than an invented duration.
        await repo.finishUpdate(row.id, row.version, row.start_at);
        break;
    }
    closed++;
  }

  return { closed };
}

/** Drives examined per run — the sweep's read budget. */
const SWEEP_WINDOW = 50;
/** Drives actually re-aggregated per run — each one geocodes, like a close. */
const MAX_ORIGINS_PER_RUN = 4;

interface OriginCandidate {
  id: number;
  car_id: number;
  import_id: number | null;
  start_after_at: number | null;
  start_before_at: number | null;
  origin_reconstructed: number;
  first_at: number | null;
  first_km: number | null;
  first_speed: number | null;
  parked_at: number | null;
  parked_lat: number | null;
  parked_lon: number | null;
  parked_km: number | null;
  parked_elev: number | null;
}

/**
 * Give old drives the origin the poller missed.
 *
 * Every drive recorded on the slow clock starts at the first sample, not where
 * the car actually pulled away — see core/driveOrigin.ts for the window and the
 * reconstruction. New drives get their origin as they open; this walks the
 * backlog once, newest first, resuming from `settings.drive_origin_swept_before`
 * so a finished sweep costs one row read per run and nothing more.
 *
 * A repaired drive is re-aggregated through `closeDrive`, which recomputes
 * distance, duration and the start address from the position rows — the same
 * code path that would have produced them had the origin been seen live.
 *
 * A repaired drive's start becomes a span, from the last reading known to show
 * the car not driving to the first sample; one repaired before starts were
 * spans gets that span in a cheap UPDATE outside the repair budget, which
 * exists for the geocoding a re-close costs.
 */
export async function repairDriveOrigins(
  db: SqlDatabase,
  geocoderBaseUrl?: string,
): Promise<{ examined: number; repaired: number }> {
  const cursor =
    (
      await db
        .prepare("SELECT drive_origin_swept_before AS wm FROM settings WHERE id = 1")
        .first<{ wm: number | null }>()
    )?.wm ?? null;
  if (cursor !== null && cursor <= 0) return { examined: 0, repaired: 0 };

  // The window is taken by id alone so every drive is examined exactly once,
  // matching or not; the neighbour joins bring what the estimate needs. The
  // previous position by time is where the car sat when the drive began —
  // typically the previous drive's end or the pre-suspend heartbeat.
  const rows = await db
    .prepare(
      `SELECT d.id, d.car_id, d.import_id, d.start_after_at, d.start_before_at, d.origin_reconstructed,
              sp.date_at AS first_at, sp.odometer AS first_km, sp.speed AS first_speed,
              pp.date_at AS parked_at, pp.latitude AS parked_lat, pp.longitude AS parked_lon,
              pp.odometer AS parked_km, pp.elevation AS parked_elev
       FROM (SELECT id, car_id, import_id, start_after_at, start_before_at, origin_reconstructed,
                    start_position_id FROM drives
             -- Not (?1 IS NULL OR id < ?1): the OR keeps SQLite from seeking the
             -- primary key, and each run read every drive above the cursor.
             WHERE id < COALESCE(?1, 9223372036854775807) AND end_date_at IS NOT NULL AND reconstructed = 0
             ORDER BY id DESC LIMIT ?2) AS d
       LEFT JOIN positions sp ON sp.id = d.start_position_id
       LEFT JOIN positions pp ON pp.id =
         (SELECT p.id FROM positions p
          WHERE p.car_id = d.car_id AND p.date_at < sp.date_at
          ORDER BY p.date_at DESC LIMIT 1)
       ORDER BY d.id DESC`,
    )
    .bind(cursor, SWEEP_WINDOW)
    .all<OriginCandidate>();

  let examined = 0;
  let repaired = 0;
  let next = cursor;
  for (const row of rows.results) {
    // Budget spent: the unexamined rest of the window waits for the next run.
    if (repaired >= MAX_ORIGINS_PER_RUN) break;
    next = row.id;
    examined++;

    if (row.first_at == null || row.parked_at == null) continue;

    if (row.origin_reconstructed === 1) {
      // Given its origin before the start was a span: the origin row is the
      // parked point, the first real sample is the next one.
      if (row.start_before_at == null) await boundReconstructedOrigin(db, row);
      continue;
    }

    if (row.first_km == null || row.parked_km == null) continue;
    const quietAt = row.start_after_at ?? (await quietBound(db, row));
    // The estimate's own thresholds decide, exactly as they would have live —
    // a 30 s pull-away at city speed is barely 150 m, and that artifact is the
    // whole reason the sweep exists.
    const origin = estimateDriveOrigin(
      {
        date_at: row.parked_at,
        latitude: row.parked_lat,
        longitude: row.parked_lon,
        odometer: row.parked_km,
        elevation: row.parked_elev,
      },
      { date_at: row.first_at, odometer: row.first_km, speed: row.first_speed },
      quietAt,
    );
    // Not moved by the first sample (it began moving then), or moved further
    // than the quiet span holds (the stretch is the hidden-event sweep's).
    if (!origin) continue;

    const repo = new PacedRepo(db, row.car_id, geocoderBaseUrl);
    await repo.insertPositions([{ driveId: row.id, attrs: origin.position }]);
    await repo.closeDrive(row.id);
    await db
      .prepare("UPDATE drives SET start_after_at = ?, start_before_at = ?, origin_reconstructed = 1 WHERE id = ?")
      .bind(origin.startAfter, origin.startBefore, row.id)
      .run();
    repaired++;
  }

  // A short window means the batch reached the oldest drive; if the run also
  // processed everything it fetched, the sweep is over.
  const done = rows.results.length < SWEEP_WINDOW && examined === rows.results.length;
  // Advance only from the cursor this run started at. A rewind landing while
  // the run was mid-flight (an import finishing, an operator resetting it)
  // must survive the run's own write, or the rewind silently never happens —
  // the run's repairs keep; a re-pass skips them for the cost of the look.
  await db
    .prepare("UPDATE settings SET drive_origin_swept_before = ? WHERE id = 1 AND drive_origin_swept_before IS ?")
    .bind(done ? 0 : next, cursor)
    .run();
  return { examined, repaired };
}

/**
 * When a drive recorded before the quiet reading was kept with it can have
 * begun at the earliest. Only one shape is knowable after the fact: the car
 * woke into the drive — its online state opened with the drive, straight from
 * asleep or offline — so it was last probed quiet within the wake window. An
 * imported drive was not polled by this logger, and anything else may have sat
 * in the slow suspended cadence; both fall back to the parked row.
 */
async function quietBound(
  db: SqlDatabase,
  row: { car_id: number; import_id: number | null; first_at: number | null; parked_at: number | null },
): Promise<number> {
  const parkedAt = row.parked_at!;
  const firstAt = row.first_at!;
  if (row.import_id != null) return parkedAt;
  const states = await db
    .prepare(
      "SELECT state, start_date_at FROM states WHERE car_id = ? AND start_date_at <= ? " +
        "ORDER BY start_date_at DESC LIMIT 2",
    )
    .bind(row.car_id, firstAt + 60_000)
    .all<{ state: string; start_date_at: number }>();
  const [online, before] = states.results;
  const wokeIntoDrive =
    online?.state === "online" &&
    Math.abs(online.start_date_at - firstAt) <= 60_000 &&
    (before?.state === "asleep" || before?.state === "offline");
  return wokeIntoDrive ? Math.max(parkedAt, Math.min(online.start_date_at, firstAt) - WAKE_WINDOW_MS) : parkedAt;
}

/** Bounds the start of a drive whose origin was reconstructed before 0006. */
async function boundReconstructedOrigin(db: SqlDatabase, row: OriginCandidate): Promise<void> {
  const sample = await db
    .prepare("SELECT MIN(date_at) AS at FROM positions WHERE drive_id = ? AND date_at > ?")
    .bind(row.id, row.first_at)
    .first<{ at: number | null }>();
  if (sample?.at == null) return;
  const quietAt = await quietBound(db, { ...row, first_at: sample.at });
  await db
    .prepare("UPDATE drives SET start_after_at = COALESCE(start_after_at, ?), start_before_at = ? WHERE id = ?")
    .bind(Math.min(quietAt, row.first_at!), sample.at, row.id)
    .run();
}

async function closeAtStart(db: SqlDatabase, table: string, id: number): Promise<void> {
  await db.prepare(`UPDATE ${table} SET end_date_at = start_date_at WHERE id = ?`).bind(id).run();
}

interface Endpoint {
  table: "drives" | "charging_processes";
  column: string;
  id: number;
  carId: number;
  latitude: number;
  longitude: number;
}

/** Every drive end and charging session pinned to one address row, with its own point. */
async function endpointsAt(db: SqlDatabase, addressId: number): Promise<Endpoint[]> {
  const sql = (table: string, column: string, position: string) =>
    `SELECT '${table}' AS tbl, '${column}' AS col, t.id AS id, t.car_id AS car_id, ` +
    `p.latitude AS latitude, p.longitude AS longitude ` +
    `FROM ${table} t JOIN positions p ON p.id = t.${position} ` +
    `WHERE t.${column} = ?1 AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL`;

  const rows = await db
    .prepare(
      [
        sql("drives", "start_address_id", "start_position_id"),
        sql("drives", "end_address_id", "end_position_id"),
        sql("charging_processes", "address_id", "position_id"),
      ].join(" UNION ALL "),
    )
    .bind(addressId)
    .all<{ tbl: string; col: string; id: number; car_id: number; latitude: number; longitude: number }>();

  return rows.results.map((r) => ({
    table: r.tbl as Endpoint["table"],
    column: r.col,
    id: r.id,
    carId: r.car_id,
    latitude: r.latitude,
    longitude: r.longitude,
  }));
}
