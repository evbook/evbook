import type { CarAttrs, ChargeAttrs, PositionAttrs } from "../core/tesla/payload";
import type { TyreAttrs } from "../core/tesla/tyres";
import { estimateDriveOrigin, type ParkedPoint } from "../core/driveOrigin";
import { calculateEnergyAdded, calculateEnergyUsed, type ChargeSample } from "../core/derive/energy";
import { repriceCharge } from "./pricing";
import { findGeofence, type GeofenceLike } from "@shared/geofence";
import { geocodeAddress } from "./geocode";
import { enrichDriveElevations } from "./terrain";
import type { SqlDatabase, SqlStatement } from "../platform/ports";

/**
 * D1 write layer. Multi-statement writes use `batch()` (atomic in D1) since
 * there are no interactive transactions.
 */

const POSITION_COLUMNS = [
  "date_at",
  "latitude",
  "longitude",
  "speed",
  "power",
  "odometer",
  "elevation",
  "ideal_battery_range_km",
  "rated_battery_range_km",
  "est_battery_range_km",
  "battery_level",
  "usable_battery_level",
  "outside_temp",
  "inside_temp",
  "fan_status",
  "driver_temp_setting",
  "passenger_temp_setting",
  "is_climate_on",
  "is_rear_defroster_on",
  "is_front_defroster_on",
  "battery_heater",
  "battery_heater_on",
  "battery_heater_no_power",
  "tpms_pressure_fl",
  "tpms_pressure_fr",
  "tpms_pressure_rl",
  "tpms_pressure_rr",
] as const satisfies readonly (keyof PositionAttrs)[];

const TYRE_COLUMNS = [
  "date_at",
  "pressure_fl",
  "pressure_fr",
  "pressure_rl",
  "pressure_rr",
  "recommended_front",
  "recommended_rear",
  "soft_warning_fl",
  "soft_warning_fr",
  "soft_warning_rl",
  "soft_warning_rr",
  "hard_warning_fl",
  "hard_warning_fr",
  "hard_warning_rl",
  "hard_warning_rr",
] as const satisfies readonly (keyof TyreAttrs)[];

const CHARGE_COLUMNS = [
  "date_at",
  "battery_heater",
  "battery_heater_on",
  "battery_heater_no_power",
  "battery_level",
  "usable_battery_level",
  "charge_energy_added",
  "charger_actual_current",
  "charger_phases",
  "charger_pilot_current",
  "charger_power",
  "charger_voltage",
  "conn_charge_cable",
  "fast_charger_present",
  "fast_charger_brand",
  "fast_charger_type",
  "ideal_battery_range_km",
  "rated_battery_range_km",
  "not_enough_power_to_heat",
  "outside_temp",
  "battery_temp_min",
  "battery_temp_max",
] as const satisfies readonly (keyof ChargeAttrs)[];

/** D1 rejects booleans; store them as 0/1. */
function bind(value: unknown): string | number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === undefined) return null;
  return value as string | number | null;
}

/** Energy a session's first sample must already show for its start to have gone unseen. */
const MIN_UNSEEN_KWH = 0.1;

export class Repo {
  constructor(
    /** Protected so the import's subclass can reuse the same connection. */
    protected db: SqlDatabase,
    /** Protected for the same reason. */
    protected readonly carId: number,
    /** Fixture geocoder for local runs; empty or omitted means real Nominatim. */
    protected readonly geocoderBaseUrl?: string,
    /** Fixture terrain service for local runs; empty or omitted means real Open-Meteo. */
    private elevationBaseUrl?: string,
  ) {}

  // ---- states ----

  /** Close any open state row and open a new one unless it is already current. */
  async startState(state: "online" | "asleep" | "offline", at: number): Promise<void> {
    const open = await this.db
      .prepare("SELECT id, state, start_date_at FROM states WHERE car_id = ? AND end_date_at IS NULL")
      .bind(this.carId)
      .first<{ id: number; state: string; start_date_at: number }>();

    if (open?.state === state) return;

    const statements: SqlStatement[] = [];
    if (open) {
      // Clamp to start_date_at so the CHECK(end >= start) constraint holds even
      // if the car reports a timestamp older than the state's start.
      statements.push(
        this.db.prepare("UPDATE states SET end_date_at = MAX(?, start_date_at) WHERE id = ?").bind(at, open.id),
      );
    }
    statements.push(
      this.db.prepare("INSERT INTO states (car_id, state, start_date_at) VALUES (?, ?, ?)").bind(this.carId, state, at),
    );
    await this.db.batch(statements);
  }

  // ---- car ----

  async updateCar(attrs: CarAttrs): Promise<void> {
    await this.db
      .prepare(
        "UPDATE cars SET model = COALESCE(?, model), trim_badging = COALESCE(?, trim_badging), " +
          "exterior_color = COALESCE(?, exterior_color), wheel_type = COALESCE(?, wheel_type), " +
          "spoiler_type = COALESCE(?, spoiler_type), name = COALESCE(?, name), updated_at = ? WHERE id = ?",
      )
      .bind(
        attrs.model,
        attrs.trim_badging,
        attrs.exterior_color,
        attrs.wheel_type,
        attrs.spoiler_type,
        attrs.name,
        Date.now(),
        this.carId,
      )
      .run();
  }

  async getCarSettings(): Promise<{
    suspend_min: number;
    suspend_after_idle_min: number;
    req_not_unlocked: boolean;
    free_supercharging: boolean;
    enabled: boolean;
  }> {
    const row = await this.db
      .prepare(
        "SELECT suspend_min, suspend_after_idle_min, req_not_unlocked, free_supercharging, enabled " +
          "FROM car_settings WHERE car_id = ?",
      )
      .bind(this.carId)
      .first<{
        suspend_min: number;
        suspend_after_idle_min: number;
        req_not_unlocked: number;
        free_supercharging: number;
        enabled: number;
      }>();
    return {
      suspend_min: row?.suspend_min ?? 21,
      suspend_after_idle_min: row?.suspend_after_idle_min ?? 15,
      req_not_unlocked: (row?.req_not_unlocked ?? 0) === 1,
      free_supercharging: (row?.free_supercharging ?? 0) === 1,
      enabled: (row?.enabled ?? 1) === 1,
    };
  }

  private async preferredRange(): Promise<"ideal" | "rated"> {
    const row = await this.db
      .prepare("SELECT preferred_range FROM settings WHERE id = 1")
      .first<{ preferred_range: string }>();
    return row?.preferred_range === "ideal" ? "ideal" : "rated";
  }

  // ---- positions ----

  /** Insert one or many positions. Returns the last inserted row id. */
  async insertPositions(rows: { driveId: number | null; attrs: PositionAttrs }[]): Promise<number | null> {
    if (rows.length === 0) return null;
    const columns = ["car_id", "drive_id", ...POSITION_COLUMNS];
    const placeholders = columns.map(() => "?").join(", ");
    const sql = `INSERT INTO positions (${columns.join(", ")}) VALUES (${placeholders}) RETURNING id`;

    const statements = rows.map((row) =>
      this.db.prepare(sql).bind(this.carId, row.driveId, ...POSITION_COLUMNS.map((c) => bind(row.attrs[c]))),
    );
    const results = await this.db.batch<{ id: number }>(statements);
    const last = results[results.length - 1]?.results?.[0];
    return last?.id ?? null;
  }

  // ---- tyres ----

  /**
   * One tyre reading. `OR IGNORE`: two snapshots carrying the same car timestamp
   * are the same reading, and the first one written stands.
   */
  async insertTyreReading(attrs: TyreAttrs): Promise<void> {
    const columns = ["car_id", ...TYRE_COLUMNS];
    const sql = `INSERT OR IGNORE INTO tyre_readings (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    await this.db
      .prepare(sql)
      .bind(this.carId, ...TYRE_COLUMNS.map((c) => bind(attrs[c])))
      .run();
  }

  // ---- drives ----

  /**
   * `firstSample` is the position that triggered the drive: when its odometer
   * shows the car already drove an unseen stretch (the poller was on the slow
   * clock when the drive began), the drive opens backdated at the car's last
   * recorded position instead — see core/driveOrigin.ts. The import replays
   * dense history and passes nothing, so it never reconstructs.
   */
  async openDrive(at: number, firstSample?: PositionAttrs, quietAt: number | null = null): Promise<number> {
    const origin = firstSample
      ? estimateDriveOrigin(await this.latestPositionBefore(firstSample.date_at), firstSample, quietAt)
      : null;
    // A span only when something went unseen: the odometer had moved by the
    // first sample, so the drive began somewhere between the last quiet reading
    // and it. A car that had not moved yet began moving at the first sample,
    // and the start stands as seen.
    const startAfter = origin?.startAfter ?? null;
    const row = await this.db
      .prepare(
        "INSERT INTO drives (car_id, start_date_at, start_after_at, start_before_at, origin_reconstructed) " +
          "VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .bind(this.carId, origin?.position.date_at ?? at, startAfter, startAfter != null ? at : null, origin ? 1 : 0)
      .first<{ id: number }>();
    if (!row) throw new Error("failed to open drive");
    if (origin) await this.insertPositions([{ driveId: row.id, attrs: origin.position }]);
    return row.id;
  }

  /**
   * Where the car last was before `at` — any position, a previous drive's end
   * included.
   *
   * Strictly before: a car found already driving when it wakes passes through
   * the state machine's `start` first, which records that same snapshot as a
   * parked row a moment before the drive opens. Taking "the latest row" read
   * that row back — the first sample itself, zero seconds old — and every drive
   * that began from sleep kept its mid-road start. The origin sweep has always
   * asked for the row before the first sample; this is the same question.
   */
  private async latestPositionBefore(at: number): Promise<ParkedPoint | null> {
    return await this.db
      .prepare(
        "SELECT date_at, latitude, longitude, odometer, elevation FROM positions " +
          "WHERE car_id = ? AND date_at < ? ORDER BY date_at DESC LIMIT 1",
      )
      .bind(this.carId, at)
      .first<ParkedPoint>();
  }

  /**
   * Aggregate the drive's positions and either update the drive row or delete it
   * (fewer than 2 positions, or under 10 m travelled) — TeslaMate's rule.
   */
  async closeDrive(
    driveId: number,
    seenAt?: number,
  ): Promise<{ deleted: boolean; distance: number | null; durationMin: number | null }> {
    const stats = await this.db
      .prepare(
        `WITH d AS (
           SELECT
             COUNT(*) OVER w AS cnt,
             FIRST_VALUE(id) OVER w AS start_position_id,
             LAST_VALUE(id) OVER w AS end_position_id,
             AVG(outside_temp) OVER w AS outside_temp_avg,
             AVG(inside_temp) OVER w AS inside_temp_avg,
             MAX(speed) OVER w AS speed_max,
             MAX(power) OVER w AS power_max,
             MIN(power) OVER w AS power_min,
             FIRST_VALUE(date_at) OVER w AS start_date_at,
             LAST_VALUE(date_at) OVER w AS end_date_at,
             -- The first and last readings that have an odometer: one sample
             -- without it at either end must not cost the drive its distance.
             FIRST_VALUE(odometer) OVER (ORDER BY odometer IS NULL, date_at) AS start_km,
             FIRST_VALUE(odometer) OVER (ORDER BY odometer IS NULL, date_at DESC) AS end_km
           FROM positions WHERE drive_id = ?1
           WINDOW w AS (ORDER BY date_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
           LIMIT 1
         ),
         -- Each range from the readings that carry it. One filter on ideal range
         -- for both dropped the rated one wherever ideal was missing (a Tessie
         -- export without the deprecated column), rated-range owners included.
         r AS (
           SELECT
             FIRST_VALUE(ideal_battery_range_km) OVER w AS start_ideal_range_km,
             LAST_VALUE(ideal_battery_range_km) OVER w AS end_ideal_range_km
           FROM positions
           WHERE drive_id = ?1 AND ideal_battery_range_km IS NOT NULL AND odometer IS NOT NULL
           WINDOW w AS (ORDER BY date_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
           LIMIT 1
         ),
         rr AS (
           SELECT
             FIRST_VALUE(rated_battery_range_km) OVER w AS start_rated_range_km,
             LAST_VALUE(rated_battery_range_km) OVER w AS end_rated_range_km
           FROM positions
           WHERE drive_id = ?1 AND rated_battery_range_km IS NOT NULL AND odometer IS NOT NULL
           WINDOW w AS (ORDER BY date_at ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING)
           LIMIT 1
         )
         SELECT d.*, r.start_ideal_range_km, r.end_ideal_range_km,
                rr.start_rated_range_km, rr.end_rated_range_km
         FROM d LEFT JOIN r ON 1 = 1 LEFT JOIN rr ON 1 = 1`,
      )
      .bind(driveId)
      .first<{
        cnt: number;
        start_position_id: number | null;
        end_position_id: number | null;
        outside_temp_avg: number | null;
        inside_temp_avg: number | null;
        speed_max: number | null;
        power_max: number | null;
        power_min: number | null;
        start_date_at: number | null;
        end_date_at: number | null;
        start_km: number | null;
        end_km: number | null;
        start_ideal_range_km: number | null;
        end_ideal_range_km: number | null;
        start_rated_range_km: number | null;
        end_rated_range_km: number | null;
      }>();

    const distance = stats?.end_km != null && stats.start_km != null ? stats.end_km - stats.start_km : null;

    if (!stats || stats.cnt < 2 || distance == null || distance < 0.01) {
      // Detach positions first so the FK does not null out a row we keep.
      await this.db.batch([
        this.db.prepare("UPDATE positions SET drive_id = NULL WHERE drive_id = ?").bind(driveId),
        this.db.prepare("DELETE FROM drives WHERE id = ?").bind(driveId),
      ]);
      return { deleted: true, distance: null, durationMin: null };
    }

    const durationMin =
      stats.end_date_at != null && stats.start_date_at != null
        ? Math.round((stats.end_date_at - stats.start_date_at) / 60_000)
        : null;

    const [startGeofence, endGeofence] = await Promise.all([
      this.geofenceForPosition(stats.start_position_id),
      this.geofenceForPosition(stats.end_position_id),
    ]);
    // Geocoding is best-effort; nulls are retried by the cron repair pass. One
    // endpoint at a time, never concurrently (Nominatim allows one request a
    // second), and not at all for an endpoint a re-close left where it was: the
    // origin sweep moves only the start, and asking again about the end would
    // cost a request — and wipe a good address if that request were refused.
    const previous = await this.db
      .prepare("SELECT start_position_id, end_position_id, start_address_id, end_address_id FROM drives WHERE id = ?")
      .bind(driveId)
      .first<{
        start_position_id: number | null;
        end_position_id: number | null;
        start_address_id: number | null;
        end_address_id: number | null;
      }>();
    const addressFor = async (
      positionId: number | null,
      keptAt: number | null | undefined,
      kept: number | null | undefined,
    ) =>
      positionId != null && positionId === keptAt && kept != null ? kept : await this.addressForPosition(positionId);
    const startAddress = await addressFor(
      stats.start_position_id,
      previous?.start_position_id,
      previous?.start_address_id,
    );
    const endAddress = await addressFor(stats.end_position_id, previous?.end_position_id, previous?.end_address_id);

    await this.db
      .prepare(
        "UPDATE drives SET start_date_at = COALESCE(?, start_date_at), end_date_at = ?, distance = ?, duration_min = ?, " +
          "speed_max = ?, power_max = ?, power_min = ?, start_km = ?, end_km = ?, " +
          "outside_temp_avg = ?, inside_temp_avg = ?, start_ideal_range_km = ?, end_ideal_range_km = ?, " +
          "start_rated_range_km = ?, end_rated_range_km = ?, start_position_id = ?, end_position_id = ?, " +
          "start_geofence_id = ?, end_geofence_id = ?, start_address_id = ?, end_address_id = ?, " +
          // A later reading that showed the drive over bounds its end. Kept
          // across a re-close (the origin sweep re-aggregates old drives) — only
          // a new one replaces it.
          "end_before_at = CASE WHEN ? > ? THEN ? ELSE end_before_at END WHERE id = ?",
      )
      .bind(
        stats.start_date_at,
        stats.end_date_at,
        distance,
        durationMin,
        stats.speed_max,
        stats.power_max,
        stats.power_min,
        stats.start_km,
        stats.end_km,
        stats.outside_temp_avg,
        stats.inside_temp_avg,
        stats.start_ideal_range_km,
        stats.end_ideal_range_km,
        stats.start_rated_range_km,
        stats.end_rated_range_km,
        stats.start_position_id,
        stats.end_position_id,
        startGeofence,
        endGeofence,
        startAddress,
        endAddress,
        seenAt ?? null,
        stats.end_date_at,
        seenAt ?? null,
        driveId,
      )
      .run();

    // After the drive row is settled, so a terrain service having a bad day
    // costs the drive its elevation profile and nothing else.
    await this.enrichElevations(driveId);

    return { deleted: false, distance, durationMin };
  }

  // ---- charging ----

  /** `quietAt`: the last reading that showed the car not charging, which bounds the start. */
  /**
   * Opens a session with its own position row and, when given, its first sample —
   * in one batch. Written one after another, a sample that failed left the
   * session behind with the actor's state still saying "not charging", so the
   * next poll opened a second session beside it.
   */
  async openChargingProcess(
    at: number,
    position: PositionAttrs,
    quietAt: number | null = null,
    firstCharge?: ChargeAttrs,
  ): Promise<number> {
    const geofenceId = await this.geofenceForPoint(position);
    const addressId = await this.resolveAddress(position.latitude, position.longitude);
    const startAfter = quietAt != null && quietAt < at ? quietAt : null;
    const positionColumns = ["car_id", "drive_id", ...POSITION_COLUMNS];
    const chargeColumns = ["charging_process_id", ...CHARGE_COLUMNS];
    // Each insert takes the row before it from last_insert_rowid(): a batch runs
    // in order on one connection, as one transaction.
    const statements = [
      this.db
        .prepare(
          `INSERT INTO positions (${positionColumns.join(", ")}) VALUES (${positionColumns.map(() => "?").join(", ")})`,
        )
        .bind(this.carId, null, ...POSITION_COLUMNS.map((c) => bind(position[c]))),
      this.db
        .prepare(
          "INSERT INTO charging_processes (car_id, start_date_at, position_id, geofence_id, address_id, " +
            "start_after_at, start_before_at) VALUES (?, ?, last_insert_rowid(), ?, ?, ?, ?) RETURNING id",
        )
        .bind(this.carId, at, geofenceId, addressId, startAfter, startAfter != null ? at : null),
    ];
    if (firstCharge) {
      statements.push(
        this.db
          .prepare(
            `INSERT INTO charges (${chargeColumns.join(", ")}) ` +
              `VALUES (last_insert_rowid(), ${CHARGE_COLUMNS.map(() => "?").join(", ")})`,
          )
          .bind(...CHARGE_COLUMNS.map((c) => bind(firstCharge[c]))),
      );
    }
    const results = await this.db.batch<{ id: number }>(statements);
    const id = results[1]?.results?.[0]?.id;
    if (id == null) throw new Error("failed to open charging process");
    return id;
  }

  async insertCharges(cprocId: number, rows: ChargeAttrs[]): Promise<void> {
    if (rows.length === 0) return;
    const columns = ["charging_process_id", ...CHARGE_COLUMNS];
    const sql = `INSERT INTO charges (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`;
    await this.db.batch(
      rows.map((attrs) => this.db.prepare(sql).bind(cprocId, ...CHARGE_COLUMNS.map((c) => bind(attrs[c])))),
    );
  }

  /** Aggregate a charging session, derive energy and cost, then refresh efficiency. */
  async completeChargingProcess(
    cprocId: number,
    seenAt?: number,
    /** False when the caller changes the session's span after and prices it then. */
    price = true,
  ): Promise<{ energyAdded: number | null; durationMin: number | null }> {
    const samples = await this.db
      .prepare(
        "SELECT date_at, charger_power, charger_voltage, charger_actual_current, charger_phases, " +
          "charge_energy_added, fast_charger_type, battery_level, ideal_battery_range_km, " +
          "rated_battery_range_km, outside_temp FROM charges WHERE charging_process_id = ? ORDER BY date_at",
      )
      .bind(cprocId)
      .all<
        ChargeSample & {
          battery_level: number | null;
          ideal_battery_range_km: number | null;
          rated_battery_range_km: number | null;
          outside_temp: number | null;
        }
      >();

    const rows = samples.results;
    if (rows.length === 0) {
      await this.db
        .prepare("UPDATE charging_processes SET end_date_at = ? WHERE id = ?")
        .bind(Date.now(), cprocId)
        .run();
      return { energyAdded: null, durationMin: null };
    }

    const first = rows[0]!;
    const last = rows[rows.length - 1]!;
    const energyAdded = calculateEnergyAdded(rows);
    const energyUsed = calculateEnergyUsed(rows);
    const durationMin = Math.round((last.date_at - first.date_at) / 60_000);
    const temps = rows.map((r) => r.outside_temp).filter((t): t is number => t != null);
    const outsideTempAvg = temps.length ? temps.reduce((a, b) => a + b, 0) / temps.length : null;

    const cproc = await this.db
      .prepare("SELECT start_after_at, end_before_at FROM charging_processes WHERE id = ?")
      .bind(cprocId)
      .first<{ start_after_at: number | null; end_before_at: number | null }>();
    const endBefore = seenAt != null && seenAt > last.date_at ? seenAt : (cproc?.end_before_at ?? null);
    // The start is a span only if the session was already under way at the
    // first sample; one that had added nothing yet began then.
    const startedUnseen = (first.charge_energy_added ?? 0) >= MIN_UNSEEN_KWH;
    const startAfter = startedUnseen ? (cproc?.start_after_at ?? null) : null;
    await this.db
      .prepare(
        "UPDATE charging_processes SET end_date_at = ?, charge_energy_added = ?, charge_energy_used = ?, " +
          "duration_min = ?, start_battery_level = ?, end_battery_level = ?, start_ideal_range_km = ?, " +
          "end_ideal_range_km = ?, start_rated_range_km = ?, end_rated_range_km = ?, outside_temp_avg = ?, " +
          "end_before_at = ?, start_after_at = ?, " +
          "start_before_at = CASE WHEN ? IS NULL THEN NULL ELSE start_before_at END WHERE id = ?",
      )
      .bind(
        last.date_at,
        energyAdded,
        energyUsed,
        durationMin,
        first.battery_level,
        last.battery_level,
        first.ideal_battery_range_km,
        last.ideal_battery_range_km,
        first.rated_battery_range_km,
        last.rated_battery_range_km,
        outsideTempAvg,
        endBefore,
        startAfter,
        startAfter,
        cprocId,
      )
      .run();

    // The place's tariff over what was just aggregated; a cost the owner typed
    // in, or one kept from before tariffs, is left as it is (db/pricing.ts).
    if (price) await repriceCharge(this.db, cprocId);
    await this.recalculateEfficiency();
    return { energyAdded, durationMin };
  }

  /**
   * Create and immediately close a session inferred from an offline range gain.
   *
   * Nobody saw it, so it is recorded as reconstructed: it happened somewhere
   * between the last reading before the outage and the first after, and has no
   * duration — the two samples bracket the outage, not the charge.
   */
  async synthesizeChargingProcess(position: PositionAttrs, charges: ChargeAttrs[], at: number): Promise<void> {
    const cprocId = await this.openChargingProcess(at, position);
    // Marked before completing, so the efficiency recalculation there skips it.
    await this.db.prepare("UPDATE charging_processes SET reconstructed = 1 WHERE id = ?").bind(cprocId).run();
    await this.insertCharges(cprocId, charges);
    // Priced once, below, once its span is the outage's.
    await this.completeChargingProcess(cprocId, undefined, false);
    const times = charges.map((c) => c.date_at);
    const after = Math.min(at, ...times);
    const before = Math.max(at, ...times);
    await this.db
      .prepare(
        "UPDATE charging_processes SET reconstructed = 1, duration_min = NULL, " +
          "start_date_at = ?1, end_date_at = ?2, start_after_at = ?1, start_before_at = ?2, " +
          "end_after_at = ?1, end_before_at = ?2 WHERE id = ?3",
      )
      .bind(after, before, cprocId)
      .run();
    // Priced again now that it is known to be reconstructed: its span is the
    // whole outage, and its energy only what the samples bracket.
    await repriceCharge(this.db, cprocId);
  }

  /**
   * Port of recalculate_efficiency/3: bucket completed sessions by
   * kWh-per-range-unit at decreasing precision and take the most common bucket
   * once it has been seen enough times. Only sessions that gained range count:
   * one that gained none has no ratio (a NULL bucket that could win the count
   * and mask a real one), and one that lost range would make it negative. Nor
   * do reconstructed sessions, whose samples bracket an outage.
   */
  async recalculateEfficiency(): Promise<void> {
    const preferred = await this.preferredRange();
    const startCol = preferred === "ideal" ? "start_ideal_range_km" : "start_rated_range_km";
    const endCol = preferred === "ideal" ? "end_ideal_range_km" : "end_rated_range_km";

    for (const [precision, threshold] of [
      [5, 8],
      [4, 5],
      [3, 3],
      [2, 2],
    ] as const) {
      const row = await this.db
        .prepare(
          `SELECT ROUND(charge_energy_added / NULLIF(${endCol} - ${startCol}, 0), ?) AS efficiency, COUNT(*) AS n
           FROM charging_processes
           WHERE car_id = ? AND duration_min > 10 AND end_battery_level <= 95 AND reconstructed = 0
             AND ${endCol} > ${startCol} AND charge_energy_added > 0
           GROUP BY efficiency ORDER BY n DESC LIMIT 1`,
        )
        .bind(precision, this.carId)
        .first<{ efficiency: number | null; n: number }>();

      if (row?.efficiency != null && row.n >= threshold) {
        await this.db
          .prepare("UPDATE cars SET efficiency = ?, updated_at = ? WHERE id = ?")
          .bind(row.efficiency, Date.now(), this.carId)
          .run();
        return;
      }
    }
  }

  // ---- updates ----

  async openUpdate(at: number): Promise<number> {
    const row = await this.db
      .prepare("INSERT INTO updates (car_id, start_date_at) VALUES (?, ?) RETURNING id")
      .bind(this.carId, at)
      .first<{ id: number }>();
    if (!row) throw new Error("failed to open update");
    return row.id;
  }

  async finishUpdate(updateId: number, version: string | null, at: number): Promise<void> {
    await this.db
      .prepare("UPDATE updates SET end_date_at = MAX(?, start_date_at), version = ? WHERE id = ?")
      .bind(at, version, updateId)
      .run();
  }

  async cancelUpdate(updateId: number): Promise<void> {
    await this.db.prepare("DELETE FROM updates WHERE id = ?").bind(updateId).run();
  }

  // ---- addresses ----

  /**
   * Called immediately before every outbound geocoding request.
   *
   * Nominatim asks for at most one request per second, and resolving one point
   * can now cost two — the address and the POI. Spacing them from here rather
   * than from the caller is what keeps that promise per *request* instead of per
   * point, which is the unit the policy is written in. A no-op for live logging,
   * where polls are minutes apart; the import overrides it.
   */
  protected async beforeGeocodeRequest(): Promise<void> {}

  /**
   * Reverse-geocode a point and return the address row id, reusing an existing
   * row when OSM reports the same place. Returns null if geocoding fails — the
   * cron repair pass retries those later, as TeslaMate's Repair worker does.
   */
  async resolveAddress(latitude: number | null, longitude: number | null): Promise<number | null> {
    return geocodeAddress(this.db, latitude, longitude, {
      baseUrl: this.geocoderBaseUrl,
      beforeRequest: () => this.beforeGeocodeRequest(),
    });
  }

  private async addressForPosition(positionId: number | null): Promise<number | null> {
    if (positionId == null) return null;
    const point = await this.db
      .prepare("SELECT latitude, longitude FROM positions WHERE id = ?")
      .bind(positionId)
      .first<{ latitude: number | null; longitude: number | null }>();
    return point ? this.resolveAddress(point.latitude, point.longitude) : null;
  }

  // ---- elevation ----

  /**
   * Fill in `elevation` for a drive's positions from the terrain cache, asking
   * the elevation service only about coordinates nothing has asked about before.
   *
   * Best-effort, like geocoding: a drive whose lookup fails keeps null
   * elevations and simply has no elevation chart. Overridden to a no-op by the
   * import, which replays history and would otherwise turn one upload into tens
   * of thousands of requests.
   */
  async enrichElevations(driveId: number): Promise<{ filled: number; requests: number; skipped: number }> {
    return enrichDriveElevations(this.db, driveId, this.elevationBaseUrl);
  }

  // ---- geofences ----

  private async geofences(): Promise<GeofenceLike[]> {
    const rows = await this.db.prepare("SELECT id, latitude, longitude, radius FROM geofences").all<GeofenceLike>();
    return rows.results;
  }

  private async geofenceForPoint(point: { latitude: number | null; longitude: number | null }): Promise<number | null> {
    if (point.latitude == null || point.longitude == null) return null;
    const all = await this.geofences();
    if (all.length === 0) return null;
    return findGeofence(point, all)?.id ?? null;
  }

  async geofenceForPosition(positionId: number | null): Promise<number | null> {
    if (positionId == null) return null;
    const point = await this.db
      .prepare("SELECT latitude, longitude FROM positions WHERE id = ?")
      .bind(positionId)
      .first<{ latitude: number | null; longitude: number | null }>();
    return point ? this.geofenceForPoint(point) : null;
  }
}
