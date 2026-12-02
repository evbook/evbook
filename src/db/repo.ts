import type { CarAttrs, ChargeAttrs, PositionAttrs } from "../core/tesla/payload";
import type { TyreAttrs } from "../core/tesla/tyres";
import { estimateDriveOrigin, type ParkedPoint } from "../core/driveOrigin";
import { findGeofence, type GeofenceLike } from "@shared/geofence";
import { geocodeAddress } from "./geocode";
import { enrichDriveElevations } from "./terrain";
import { repriceCharge } from "./pricing";
import { calculateEnergyAdded, calculateEnergyUsed } from "../core/derive/energy";
import { DEFAULT_SLEEP_SETTINGS } from "../core/machine/rules";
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

/** D1 rejects booleans; store them as 0/1. */
function bind(value: unknown): string | number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (value === undefined) return null;
  return value as string | number | null;
}

const CHARGE_COLUMNS = [
  "date_at",
  "battery_level",
  "usable_battery_level",
  "charge_energy_added",
  "charger_power",
  "charger_voltage",
  "charger_actual_current",
  "charger_phases",
  "charger_pilot_current",
  "conn_charge_cable",
  "fast_charger_present",
  "fast_charger_brand",
  "fast_charger_type",
  "ideal_battery_range_km",
  "rated_battery_range_km",
  "not_enough_power_to_heat",
  "battery_heater",
  "battery_heater_on",
  "battery_heater_no_power",
  "outside_temp",
  "battery_temp_min",
  "battery_temp_max",
] as const satisfies readonly (keyof ChargeAttrs)[];
const CHARGE_COLUMNS_COUNT = CHARGE_COLUMNS.length;

/** What a caller sees when the database answers a row-creating insert with no id. */
const driveOpenFailedText = "the database returned no id for the new drive";
const sessionOpenFailedText = "the database returned no id for the new charging session";
const updateOpenFailedText = "the database returned no id for the new software update";

/** Samples per statement: D1 binds at most 100 values, and a sample has 22 (review M7). */
const SAMPLES_PER_STATEMENT = Math.floor(100 / CHARGE_COLUMNS_COUNT);

/** A drive shorter than this (10 m), or going backwards, is not a drive (M7 R4). */
const MIN_DRIVE_KM = 0.01;
/** A first sample showing at least this much added: the session was under way before it was seen (M7 R12). */
const UNDER_WAY_KWH = 0.1;
/** The efficiency vote's levels, tried in order: decimals, and how many sessions must agree (M7 R18). */
const efficiencyVoteLevels: readonly (readonly [decimals: number, votes: number])[] = [
  [5, 8],
  [4, 5],
  [3, 3],
  [2, 2],
];

interface DriveSummaryRow {
  cnt: number;
  speed_max: number | null;
  power_max: number | null;
  power_min: number | null;
  outside_temp_avg: number | null;
  inside_temp_avg: number | null;
  start_id: number | null;
  start_date_at: number | null;
  start_lat: number | null;
  start_lng: number | null;
  end_id: number | null;
  end_date_at: number | null;
  end_lat: number | null;
  end_lng: number | null;
  start_km: number | null;
  end_km: number | null;
  start_ideal_range_km: number | null;
  end_ideal_range_km: number | null;
  start_rated_range_km: number | null;
  end_rated_range_km: number | null;
}

interface SampleRow {
  date_at: number;
  charge_energy_added: number | null;
  charger_power: number | null;
  charger_voltage: number | null;
  charger_actual_current: number | null;
  charger_phases: number | null;
  fast_charger_type: string | null;
  battery_level: number | null;
  ideal_battery_range_km: number | null;
  rated_battery_range_km: number | null;
  outside_temp: number | null;
}

/** A parked position's identity: the same time at the same place is the same reading. */
function positionKey(p: { date_at: number; latitude: number | null; longitude: number | null }): string {
  return `${p.date_at}|${p.latitude ?? ""}|${p.longitude ?? ""}`;
}

/** Milliseconds to whole minutes, halves up. */
function minutesHalfUp(ms: number): number {
  return Math.round(ms / 60_000);
}

function meanOfKnown(values: (number | null)[]): number | null {
  const known = values.filter((v): v is number => v != null);
  return known.length > 0 ? known.reduce((sum, v) => sum + v, 0) / known.length : null;
}

/** Energy (M2) and the mean outside temperature over a session's samples, in time order. */
function sessionTotals(samples: readonly (Pick<SampleRow, keyof SampleRow> | ChargeAttrs)[]): {
  energyAdded: number | null;
  energyUsed: number | null;
  outsideTempAvg: number | null;
} {
  const rows = samples.map((s) => ({
    date_at: s.date_at,
    charger_power: s.charger_power ?? null,
    charger_voltage: s.charger_voltage ?? null,
    charger_actual_current: s.charger_actual_current ?? null,
    charger_phases: s.charger_phases ?? null,
    charge_energy_added: s.charge_energy_added ?? null,
    fast_charger_type: s.fast_charger_type ?? null,
  }));
  return {
    energyAdded: calculateEnergyAdded(rows),
    energyUsed: calculateEnergyUsed(rows),
    outsideTempAvg: meanOfKnown(samples.map((s) => s.outside_temp ?? null)),
  };
}

/**
 * The efficiency vote (M7 R18): at each level, the most common ratio rounded
 * to that many decimals (halves away from zero; ratios here are positive), if
 * enough sessions share it. A tie between equally common values goes to the
 * smaller one. Null when no level qualifies.
 */
export function modalEfficiency(ratios: readonly number[]): number | null {
  const usable = ratios.filter((r) => Number.isFinite(r) && r > 0);
  for (const [decimals, votes] of efficiencyVoteLevels) {
    const factor = 10 ** decimals;
    const votesByRoundedRatio = new Map<number, number>();
    for (const ratio of usable) {
      const key = Math.round(ratio * factor);
      votesByRoundedRatio.set(key, (votesByRoundedRatio.get(key) ?? 0) + 1);
    }
    let best: [key: number, count: number] | null = null;
    for (const [key, count] of votesByRoundedRatio) {
      if (!best || count > best[1] || (count === best[1] && key < best[0])) best = [key, count];
    }
    if (best && best[1] >= votes) return best[0] / factor;
  }
  return null;
}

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
    /** Untallied handle for best-effort follow-up writes whose failures are caught locally. */
    private readonly bestEffortDb: SqlDatabase = db,
  ) {}

  // ---- states ----

  /** Make `state` the car's current `states` row from `at`. */
  async startState(state: "online" | "asleep" | "offline", at: number): Promise<void> {
    // One batch, so the close and the insert land together or not at all (M7
    // R1): an open row of the same state is left alone, a different one is
    // closed (never before its own start), and the new row goes in only when
    // no row is open any more.
    await this.db.batch([
      this.db
        .prepare(
          "UPDATE states SET end_date_at = MAX(?, start_date_at) WHERE car_id = ? AND end_date_at IS NULL AND state <> ?",
        )
        .bind(at, this.carId, state),
      this.db
        .prepare(
          "INSERT INTO states (car_id, state, start_date_at) SELECT ?, ?, ? " +
            "WHERE NOT EXISTS (SELECT 1 FROM states WHERE car_id = ? AND end_date_at IS NULL)",
        )
        .bind(this.carId, state, at, this.carId),
    ]);
  }

  // ---- car ----

  /** Fill in the descriptive `cars` columns a reading carries. */
  async updateCar(attrs: CarAttrs): Promise<void> {
    // A null keeps what is stored (M7 R2); `updated_at` moves on every call.
    await this.db
      .prepare(
        "UPDATE cars SET model = COALESCE(?, model), trim_badging = COALESCE(?, trim_badging), " +
          "exterior_color = COALESCE(?, exterior_color), wheel_type = COALESCE(?, wheel_type), " +
          "spoiler_type = COALESCE(?, spoiler_type), name = COALESCE(?, name), updated_at = ? WHERE id = ?",
      )
      .bind(
        bind(attrs.model),
        bind(attrs.trim_badging),
        bind(attrs.exterior_color),
        bind(attrs.wheel_type),
        bind(attrs.spoiler_type),
        bind(attrs.name),
        Date.now(),
        this.carId,
      )
      .run();
  }

  /** The car's `car_settings` row. */
  async getCarSettings(): Promise<{
    enabled: boolean;
    suspend_min: number;
    suspend_after_idle_min: number;
    req_not_unlocked: boolean;
    free_supercharging: boolean;
  }> {
    const row = await this.db
      .prepare(
        "SELECT enabled, suspend_min, suspend_after_idle_min, req_not_unlocked, free_supercharging " +
          "FROM car_settings WHERE car_id = ?",
      )
      .bind(this.carId)
      .first<{
        enabled: number;
        suspend_min: number;
        suspend_after_idle_min: number;
        req_not_unlocked: number;
        free_supercharging: number;
      }>();
    // A car with no row behaves as the column defaults (M5 R91).
    return {
      enabled: row ? row.enabled !== 0 : true,
      suspend_min: row?.suspend_min ?? DEFAULT_SLEEP_SETTINGS.suspend_min,
      suspend_after_idle_min: row?.suspend_after_idle_min ?? DEFAULT_SLEEP_SETTINGS.suspend_after_idle_min,
      req_not_unlocked: row ? row.req_not_unlocked !== 0 : false,
      free_supercharging: row ? row.free_supercharging !== 0 : false,
    };
  }

  /** Whether the car has any `states` row: a timeline, so a past (M5 R81). */
  async hasStates(): Promise<boolean> {
    const row = await this.db
      .prepare("SELECT 1 AS found FROM states WHERE car_id = ? LIMIT 1")
      .bind(this.carId)
      .first<{ found: number }>();
    return row !== null;
  }

  /** The car's drives, sessions and installs with no end. */
  async openRows(): Promise<
    { kind: "drive" | "charge" | "update"; id: number; version: string | null; start_date_at: number }[]
  > {
    const rows = await this.db
      .prepare(
        "SELECT 'drive' AS kind, id, NULL AS version, start_date_at FROM drives WHERE car_id = ?1 AND end_date_at IS NULL " +
          "UNION ALL SELECT 'charge', id, NULL, start_date_at FROM charging_processes WHERE car_id = ?1 AND end_date_at IS NULL " +
          "UNION ALL SELECT 'update', id, version, start_date_at FROM updates WHERE car_id = ?1 AND end_date_at IS NULL",
      )
      .bind(this.carId)
      .all<{ kind: "drive" | "charge" | "update"; id: number; version: string | null; start_date_at: number }>();
    return rows.results;
  }

  /**
   * Rewrite the car's own row: a write that changes one row and needs no
   * reading of the car. The write-error probe when no reading is held
   * (amendments-7 W3).
   */
  async touchCar(): Promise<void> {
    await this.db.prepare("UPDATE cars SET updated_at = ? WHERE id = ?").bind(Date.now(), this.carId).run();
  }

  // ---- positions ----

  /** Insert one or many positions. Returns the last inserted row id. */
  async insertPositions(rows: { driveId: number | null; attrs: PositionAttrs }[]): Promise<number | null> {
    return (await this.writePositions(rows)).lastId;
  }

  /**
   * Insert positions and say how many were stored: rows refused as a
   * duplicate (below) are not, and a caller that counts what it wrote (the
   * import) must not count them (amendment F3).
   */
  async writePositions(
    rows: { driveId: number | null; attrs: PositionAttrs }[],
  ): Promise<{ lastId: number | null; written: number }> {
    if (rows.length === 0) return { lastId: null, written: 0 };
    // An open session's start position is never stored a second time: a
    // parked row at the same time and place is that same reading (amendment
    // C3, M7 E43).
    const known = await this.openSessionStarts(rows.filter((r) => r.driveId === null).map((r) => r.attrs.date_at));
    rows = rows.filter((row) => row.driveId !== null || !known.has(positionKey(row.attrs)));
    if (rows.length === 0) return { lastId: null, written: 0 };
    const columns = ["car_id", "drive_id", ...POSITION_COLUMNS];
    const placeholders = columns.map(() => "?").join(", ");
    const sql = `INSERT INTO positions (${columns.join(", ")}) VALUES (${placeholders}) RETURNING id`;

    const statements = rows.map((row) =>
      this.db.prepare(sql).bind(this.carId, row.driveId, ...POSITION_COLUMNS.map((c) => bind(row.attrs[c]))),
    );
    const results = await this.db.batch<{ id: number }>(statements);
    const last = results[results.length - 1]?.results?.[0];
    return { lastId: last?.id ?? null, written: rows.length };
  }

  /**
   * Work a writer may hold back until a batch of writes is done: nothing for
   * live logging. The import's writer defers the efficiency vote to here
   * (clean-room-specs/_AMENDMENTS-5 E6).
   */
  async settleDeferred(_force = false): Promise<void> {}

  /** The start positions of the car's open sessions, by time and place. */
  private async openSessionStarts(times: number[]): Promise<Map<string, number>> {
    const keys = new Map<string, number>();
    if (!times.some((t) => typeof t === "number")) return keys;
    // Query via the car's open-session partial index (1 bound parameter) rather
    // than `p.date_at IN (...)`, which can exceed D1's 100-parameter cap on
    // batched imports of 100+ parked positions.
    const rows = await this.db
      .prepare(
        "SELECT p.id, p.date_at, p.latitude, p.longitude FROM charging_processes cp " +
          "JOIN positions p ON p.id = cp.position_id WHERE cp.car_id = ? AND cp.end_date_at IS NULL",
      )
      .bind(this.carId)
      .all<{ id: number; date_at: number; latitude: number | null; longitude: number | null }>();
    for (const row of rows.results) keys.set(positionKey(row), row.id);
    return keys;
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
    const drive = this.db
      .prepare(
        "INSERT INTO drives (car_id, start_date_at, start_after_at, start_before_at, origin_reconstructed) " +
          "VALUES (?, ?, ?, ?, ?) RETURNING id",
      )
      .bind(this.carId, origin?.position.date_at ?? at, startAfter, startAfter != null ? at : null, origin ? 1 : 0);
    // The drive and its reconstructed origin in one batch: a failed origin
    // must not leave an open drive whose id nobody learns (review M1).
    const results = await this.db.batch<{ id: number }>(
      origin ? [drive, this.newDriveOrigin(origin.position)] : [drive],
    );
    const id = results[0]?.results?.[0]?.id;
    if (id == null) throw new Error(driveOpenFailedText);
    return id;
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
   * Close a drive and fill in its totals from its positions, or delete it when
   * it is not a real drive (M7 R3–R9). `seenAt` is the time of the reading that
   * showed the drive was over: it bounds the end when it is later than the last
   * position. Closing again recomputes everything, and may discard a drive that
   * was kept before.
   */
  async closeDrive(
    driveId: number,
    seenAt?: number,
  ): Promise<{ deleted: boolean; distance: number | null; durationMin: number | null }> {
    // Aggregate in SQL so long drives (thousands of positions) return one row
    // across the Worker/D1 boundary; the endpoint seeks use positions_drive_id_date_at.
    const summary = await this.db
      .prepare(
        "SELECT agg.cnt, agg.speed_max, agg.power_max, agg.power_min, agg.outside_temp_avg, agg.inside_temp_avg, " +
          "first_pos.id AS start_id, first_pos.date_at AS start_date_at, first_pos.latitude AS start_lat, first_pos.longitude AS start_lng, " +
          "last_pos.id AS end_id, last_pos.date_at AS end_date_at, last_pos.latitude AS end_lat, last_pos.longitude AS end_lng, " +
          "(SELECT odometer FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL ORDER BY date_at ASC, id ASC LIMIT 1) AS start_km, " +
          "(SELECT odometer FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL ORDER BY date_at DESC, id DESC LIMIT 1) AS end_km, " +
          "(SELECT ideal_battery_range_km FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL AND ideal_battery_range_km IS NOT NULL ORDER BY date_at ASC, id ASC LIMIT 1) AS start_ideal_range_km, " +
          "(SELECT ideal_battery_range_km FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL AND ideal_battery_range_km IS NOT NULL ORDER BY date_at DESC, id DESC LIMIT 1) AS end_ideal_range_km, " +
          "(SELECT rated_battery_range_km FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL AND rated_battery_range_km IS NOT NULL ORDER BY date_at ASC, id ASC LIMIT 1) AS start_rated_range_km, " +
          "(SELECT rated_battery_range_km FROM positions WHERE drive_id = ?1 AND odometer IS NOT NULL AND rated_battery_range_km IS NOT NULL ORDER BY date_at DESC, id DESC LIMIT 1) AS end_rated_range_km " +
          "FROM (SELECT COUNT(*) AS cnt, MAX(speed) AS speed_max, MAX(power) AS power_max, MIN(power) AS power_min, " +
          "AVG(outside_temp) AS outside_temp_avg, AVG(inside_temp) AS inside_temp_avg FROM positions WHERE drive_id = ?1) agg " +
          "LEFT JOIN (SELECT id, date_at, latitude, longitude FROM positions WHERE drive_id = ?1 ORDER BY date_at ASC, id ASC LIMIT 1) first_pos ON 1 = 1 " +
          "LEFT JOIN (SELECT id, date_at, latitude, longitude FROM positions WHERE drive_id = ?1 ORDER BY date_at DESC, id DESC LIMIT 1) last_pos ON 1 = 1",
      )
      .bind(driveId)
      .first<DriveSummaryRow>();

    const startKm = summary?.start_km ?? null;
    const endKm = summary?.end_km ?? null;
    const distance = startKm != null && endKm != null ? endKm - startKm : null;

    // The discard rule (R4): too few positions, no odometer, or under 10 m.
    if (
      !summary ||
      summary.cnt < 2 ||
      distance == null ||
      distance < MIN_DRIVE_KM ||
      summary.start_id == null ||
      summary.end_id == null ||
      summary.start_date_at == null ||
      summary.end_date_at == null
    ) {
      await this.db.batch([
        this.db.prepare("UPDATE positions SET drive_id = NULL WHERE drive_id = ?").bind(driveId),
        this.db.prepare("DELETE FROM drives WHERE id = ?").bind(driveId),
      ]);
      return { deleted: true, distance: null, durationMin: null };
    }

    const first = {
      id: summary.start_id,
      date_at: summary.start_date_at,
      latitude: summary.start_lat,
      longitude: summary.start_lng,
    };
    const last = {
      id: summary.end_id,
      date_at: summary.end_date_at,
      latitude: summary.end_lat,
      longitude: summary.end_lng,
    };
    const durationMin = minutesHalfUp(last.date_at - first.date_at);

    const before = await this.db
      .prepare("SELECT start_position_id, end_position_id, start_address_id, end_address_id FROM drives WHERE id = ?")
      .bind(driveId)
      .first<{
        start_position_id: number | null;
        end_position_id: number | null;
        start_address_id: number | null;
        end_address_id: number | null;
      }>();

    // R6: an end that still points at the same position keeps its address with
    // no request; otherwise it is looked up, the two ends one after the other.
    const startAddress =
      before?.start_position_id === first.id && before.start_address_id != null
        ? before.start_address_id
        : await this.addressOrNull(first.latitude, first.longitude);
    const endAddress =
      before?.end_position_id === last.id && before.end_address_id != null
        ? before.end_address_id
        : await this.addressOrNull(last.latitude, last.longitude);

    await this.db
      .prepare(
        "UPDATE drives SET start_date_at = ?, end_date_at = ?, distance = ?, duration_min = ?, speed_max = ?, " +
          "power_max = ?, power_min = ?, start_km = ?, end_km = ?, outside_temp_avg = ?, inside_temp_avg = ?, " +
          "start_ideal_range_km = ?, end_ideal_range_km = ?, start_rated_range_km = ?, end_rated_range_km = ?, " +
          "start_position_id = ?, end_position_id = ?, start_geofence_id = ?, end_geofence_id = ?, " +
          "start_address_id = ?, end_address_id = ?, " +
          "end_before_at = CASE WHEN ? IS NOT NULL AND ? > ? THEN ? ELSE end_before_at END WHERE id = ?",
      )
      .bind(
        first.date_at,
        last.date_at,
        distance,
        durationMin,
        summary.speed_max,
        summary.power_max,
        summary.power_min,
        startKm,
        endKm,
        summary.outside_temp_avg,
        summary.inside_temp_avg,
        summary.start_ideal_range_km,
        summary.end_ideal_range_km,
        summary.start_rated_range_km,
        summary.end_rated_range_km,
        first.id,
        last.id,
        ...(await this.geofencesForPoints([first, last])),
        startAddress,
        endAddress,
        // R5: the seen-over time bounds the end only when it is later than it.
        seenAt ?? null,
        seenAt ?? null,
        last.date_at,
        seenAt ?? null,
        driveId,
      )
      .run();

    // R7: best effort; a failed request never undoes the close.
    try {
      await this.enrichElevations(driveId);
    } catch {
      // Elevations stay null; the drive simply has no elevation chart.
    }
    return { deleted: false, distance, durationMin };
  }

  /**
   * Work that follows a committed write and can be recomputed later: logged
   * and dropped on failure, never thrown to the caller, whose row exists.
   */
  private async followUp(what: string, work: () => Promise<unknown>): Promise<void> {
    try {
      await work();
    } catch (error) {
      console.warn(`repo: ${what} after a committed write failed (${error instanceof Error ? error.name : "error"})`);
    }
  }

  /** The writer's address resolution, best effort: null when it fails (M8 fills it in later). */
  private async addressOrNull(latitude: number | null, longitude: number | null): Promise<number | null> {
    if (latitude == null || longitude == null) return null;
    try {
      return await this.resolveAddress(latitude, longitude);
    } catch {
      return null;
    }
  }

  // ---- charging ----

  /**
   * Open a `charging_processes` row at `at`, with its own position row and,
   * when given, its first `charges` row; returns its id. `quietAt` is the last
   * reading that showed the car not charging. The three rows are one atomic
   * batch (M7 R10): if any is refused, none remains.
   */
  async openChargingProcess(
    at: number,
    position: PositionAttrs,
    quietAt: number | null = null,
    firstCharge?: ChargeAttrs,
  ): Promise<number> {
    const geofenceId = await this.geofenceForPoint(position);
    const addressId = await this.addressOrNull(position.latitude, position.longitude);
    const startAfter = quietAt != null && quietAt < at ? quietAt : null;
    const statements: SqlStatement[] = [
      this.positionInsert(null, position),
      // `last_insert_rowid()` is the position just inserted, in the same batch.
      this.db
        .prepare(
          "INSERT INTO charging_processes (car_id, start_date_at, position_id, geofence_id, address_id, " +
            "start_after_at, start_before_at) VALUES (?, ?, last_insert_rowid(), ?, ?, ?, ?) RETURNING id",
        )
        .bind(this.carId, at, geofenceId, addressId, startAfter, startAfter != null ? at : null),
    ];
    if (firstCharge) statements.push(...this.newSessionSamples([firstCharge]));
    const results = await this.db.batch<{ id: number }>(statements);
    const id = results[1]?.results?.[0]?.id;
    if (id == null) throw new Error(sessionOpenFailedText);
    return id;
  }

  /** Add `charges` rows to a session, all in one batch (M7 R11). */
  async insertCharges(sessionId: number, rows: ChargeAttrs[]): Promise<void> {
    if (rows.length === 0) return;
    await this.db.batch(rows.map((row) => this.chargeInsert(sessionId, row)));
  }

  /**
   * Close a session and fill in its totals from its samples (M7 R12);
   * `seenAt` is the time of the reading that showed it was over. `price` false
   * leaves the pricing to the caller. The car's efficiency is worked out again
   * whenever the session had samples.
   */
  async completeChargingProcess(
    sessionId: number,
    seenAt?: number,
    price = true,
    final?: { position: PositionAttrs; charge: ChargeAttrs },
  ): Promise<{ energyAdded: number | null; durationMin: number | null; positionWritten?: boolean }> {
    const samples = await this.samplesOf(sessionId);
    const statements: SqlStatement[] = [];
    let positionWritten = false;
    if (final) {
      // The final sample, its parked position and the totals must commit together.
      // Keep the parked-position deduplication used by writePositions.
      const starts = await this.openSessionStarts([final.position.date_at]);
      positionWritten = !starts.has(positionKey(final.position));
      if (positionWritten) statements.push(this.positionInsert(null, final.position));
      statements.push(this.chargeInsert(sessionId, final.charge));
      samples.push(final.charge);
      // A late sample still belongs at its reading time; ties follow insertion order.
      if (samples.length > 1 && samples[samples.length - 2]!.date_at > final.charge.date_at) {
        samples.sort((a, b) => a.date_at - b.date_at);
      }
    }
    if (samples.length === 0) {
      // Nothing to date it by but its own start: never the wall clock, which in
      // a replay is long after the session.
      await this.db
        .prepare("UPDATE charging_processes SET end_date_at = start_date_at WHERE id = ?")
        .bind(sessionId)
        .run();
      return { energyAdded: null, durationMin: null };
    }

    const totals = sessionTotals(samples);
    const first = samples[0]!;
    const last = samples[samples.length - 1]!;
    const durationMin = minutesHalfUp(last.date_at - first.date_at);
    // Under way before it was seen when the first sample already shows energy:
    // then the start span stands; otherwise the session began as seen.
    const underWay = (first.charge_energy_added ?? 0) >= UNDER_WAY_KWH;
    const update = this.db
      .prepare(
        "UPDATE charging_processes SET end_date_at = ?, charge_energy_added = ?, charge_energy_used = ?, " +
          "duration_min = ?, start_battery_level = ?, end_battery_level = ?, start_ideal_range_km = ?, " +
          "end_ideal_range_km = ?, start_rated_range_km = ?, end_rated_range_km = ?, outside_temp_avg = ?, " +
          "end_before_at = CASE WHEN ? IS NOT NULL AND ? > ? THEN ? ELSE end_before_at END, " +
          "start_after_at = CASE WHEN ? THEN start_after_at ELSE NULL END, " +
          "start_before_at = CASE WHEN ? THEN start_before_at ELSE NULL END, " +
          // Priced below, best effort; until then the stale-cost sweep owns it (review H1).
          "cost_stale = CASE WHEN ? AND (cost_source IS NULL OR cost_source <> 'manual') THEN 1 ELSE cost_stale END " +
          "WHERE id = ?",
      )
      .bind(
        last.date_at,
        totals.energyAdded,
        totals.energyUsed,
        durationMin,
        first.battery_level,
        last.battery_level,
        first.ideal_battery_range_km,
        last.ideal_battery_range_km,
        first.rated_battery_range_km,
        last.rated_battery_range_km,
        totals.outsideTempAvg,
        seenAt ?? null,
        seenAt ?? null,
        last.date_at,
        seenAt ?? null,
        underWay ? 1 : 0,
        underWay ? 1 : 0,
        price ? 1 : 0,
        sessionId,
      );
    if (final) await this.db.batch([...statements, update]);
    else await update.run();

    // Recomputable follow-ups: the session is complete once the update above is
    // in, and a failure here must not make the caller treat it as still open.
    if (price) await this.followUp("pricing", () => repriceCharge(this.bestEffortDb, sessionId));
    await this.followUp("efficiency", () => this.recalculateEfficiency(undefined, this.bestEffortDb));
    return { energyAdded: totals.energyAdded, durationMin, ...(final && { positionWritten }) };
  }

  /**
   * Write a whole session nobody saw, after the fact (M7 R13): the car's range
   * rose while it could not be reached. `at` is the time of the car's last
   * reading before; the span runs from the earliest of it and the samples to the
   * latest. Written whole, flagged reconstructed, in one batch, so it is never
   * counted in efficiency, then priced over its final span.
   */
  async synthesizeChargingProcess(position: PositionAttrs, charges: ChargeAttrs[], at: number): Promise<void> {
    const times = [at, ...charges.map((c) => c.date_at)];
    const start = Math.min(...times);
    const end = Math.max(...times);
    const sorted = [...charges].sort((a, b) => a.date_at - b.date_at);
    const first = sorted[0];
    const last = sorted[sorted.length - 1];
    const totals = sessionTotals(sorted);
    const geofenceId = await this.geofenceForPoint(position);
    const addressId = await this.addressOrNull(position.latitude, position.longitude);

    const statements: SqlStatement[] = [
      this.positionInsert(null, position),
      this.db
        .prepare(
          "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, position_id, geofence_id, address_id, " +
            "charge_energy_added, charge_energy_used, duration_min, start_battery_level, end_battery_level, " +
            "start_ideal_range_km, end_ideal_range_km, start_rated_range_km, end_rated_range_km, outside_temp_avg, " +
            "start_after_at, start_before_at, end_after_at, end_before_at, reconstructed, cost_stale) " +
            "VALUES (?, ?, ?, last_insert_rowid(), ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1) RETURNING id",
        )
        .bind(
          this.carId,
          start,
          end,
          geofenceId,
          addressId,
          totals.energyAdded,
          totals.energyUsed,
          bind(first?.battery_level),
          bind(last?.battery_level),
          bind(first?.ideal_battery_range_km),
          bind(last?.ideal_battery_range_km),
          bind(first?.rated_battery_range_km),
          bind(last?.rated_battery_range_km),
          totals.outsideTempAvg,
          start,
          end,
          start,
          end,
        ),
    ];
    statements.push(...this.newSessionSamples(sorted));
    const results = await this.db.batch<{ id: number }>(statements);
    const id = results[1]?.results?.[0]?.id;
    // Priced once the rows exist; a failure leaves it to the stale-cost sweep (review H1).
    if (id != null) await this.followUp("pricing", () => repriceCharge(this.bestEffortDb, id));
  }

  /**
   * Recompute the car's `cars.efficiency` (kWh per km of range) from its
   * sessions (M7 R17, R18): the most common ratio of energy added to range
   * gained, at the first precision enough sessions agree on. With no level
   * qualifying, the stored value stays as it was.
   */
  async recalculateEfficiency(preferredRange?: "ideal" | "rated", db: SqlDatabase = this.db): Promise<void> {
    // The caller may already know it (the settings route, per car; review L6).
    const preferred =
      preferredRange ??
      (
        await db
          .prepare("SELECT preferred_range FROM settings WHERE id = 1")
          .first<{ preferred_range: string | null }>()
      )?.preferred_range;
    const kind = preferred === "ideal" ? "ideal" : "rated";
    const rows = await db
      .prepare(
        `SELECT charge_energy_added AS kwh, start_${kind}_range_km AS start_km, end_${kind}_range_km AS end_km ` +
          "FROM charging_processes WHERE car_id = ? AND duration_min > 10 AND end_battery_level <= 95 " +
          `AND reconstructed = 0 AND end_${kind}_range_km > start_${kind}_range_km AND charge_energy_added > 0`,
      )
      .bind(this.carId)
      .all<{ kwh: number; start_km: number; end_km: number }>();
    const ratios = rows.results.map((r) => r.kwh / (r.end_km - r.start_km));
    const efficiency = modalEfficiency(ratios);
    if (efficiency === null) return;
    await db
      .prepare("UPDATE cars SET efficiency = ?, updated_at = ? WHERE id = ?")
      .bind(efficiency, Date.now(), this.carId)
      .run();
  }

  private async samplesOf(sessionId: number): Promise<SampleRow[]> {
    const rows = await this.db
      .prepare(
        "SELECT date_at, charge_energy_added, charger_power, charger_voltage, charger_actual_current, " +
          "charger_phases, fast_charger_type, battery_level, ideal_battery_range_km, rated_battery_range_km, " +
          "outside_temp FROM charges WHERE charging_process_id = ? ORDER BY date_at, id",
      )
      .bind(sessionId)
      .all<SampleRow>();
    return rows.results;
  }

  private positionInsert(driveId: number | null, attrs: PositionAttrs): SqlStatement {
    const columns = ["car_id", "drive_id", ...POSITION_COLUMNS];
    return this.db
      .prepare(`INSERT INTO positions (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`)
      .bind(this.carId, driveId, ...POSITION_COLUMNS.map((c) => bind(attrs[c])));
  }

  /** A position of the drive inserted by the statement just before this one, in the same batch. */
  private newDriveOrigin(attrs: PositionAttrs): SqlStatement {
    return this.db
      .prepare(
        `WITH drive(id) AS MATERIALIZED (SELECT last_insert_rowid()) ` +
          `INSERT INTO positions (car_id, drive_id, ${POSITION_COLUMNS.join(", ")}) ` +
          `SELECT ?, drive.id, ${POSITION_COLUMNS.map(() => "?").join(", ")} FROM drive`,
      )
      .bind(this.carId, ...POSITION_COLUMNS.map((c) => bind(attrs[c])));
  }

  /** A `charges` row of session `sessionId`. */
  private chargeInsert(sessionId: number, attrs: ChargeAttrs): SqlStatement {
    const columns = CHARGE_COLUMNS.join(", ");
    const values = CHARGE_COLUMNS.map(() => "?").join(", ");
    return this.db
      .prepare(`INSERT INTO charges (charging_process_id, ${columns}) VALUES (?, ${values})`)
      .bind(sessionId, ...CHARGE_COLUMNS.map((c) => bind(attrs[c])));
  }

  /**
   * The samples of the session inserted by the statement just before this one
   * in the same batch (M7 R13 as amended, A1). The session's id is taken once,
   * from `last_insert_rowid()`, into a materialised CTE before any sample of
   * the statement is inserted: one statement per sample would read it again
   * after the previous sample went in, and get that sample's id instead.
   * Nothing depends on the ids rows already in the database happen to have.
   *
   * D1 binds at most 100 values per statement, 22 per sample here, so the
   * samples go four to a statement (review M7). Each statement after the first
   * takes the session from the sample inserted just before it.
   */
  private newSessionSamples(rows: readonly ChargeAttrs[]): SqlStatement[] {
    const columns = CHARGE_COLUMNS.join(", ");
    const select = `SELECT session.id, ${CHARGE_COLUMNS.map(() => "?").join(", ")} FROM session`;
    const statements: SqlStatement[] = [];
    for (let start = 0; start < rows.length; start += SAMPLES_PER_STATEMENT) {
      const chunk = rows.slice(start, start + SAMPLES_PER_STATEMENT);
      const session =
        start === 0
          ? "SELECT last_insert_rowid()"
          : "SELECT charging_process_id FROM charges WHERE id = last_insert_rowid()";
      statements.push(
        this.db
          .prepare(
            `WITH session(id) AS MATERIALIZED (${session}) ` +
              `INSERT INTO charges (charging_process_id, ${columns}) ${chunk.map(() => select).join(" UNION ALL ")}`,
          )
          .bind(...chunk.flatMap((row) => CHARGE_COLUMNS.map((c) => bind(row[c])))),
      );
    }
    return statements;
  }

  // ---- updates ----

  /** Open an `updates` row starting at `at`; returns its id (M7 R14). */
  async openUpdate(at: number): Promise<number> {
    const row = await this.db
      .prepare("INSERT INTO updates (car_id, start_date_at) VALUES (?, ?) RETURNING id")
      .bind(this.carId, at)
      .first<{ id: number }>();
    if (!row) throw new Error(updateOpenFailedText);
    return row.id;
  }

  /** Close an `updates` row at `at` (never before its start) with the version installed (M7 R15). */
  async finishUpdate(updateId: number, version: string | null, at: number): Promise<void> {
    await this.db
      .prepare("UPDATE updates SET end_date_at = MAX(?, start_date_at), version = ? WHERE id = ?")
      .bind(at, version, updateId)
      .run();
  }

  /** Remove an `updates` row for an update that did not happen (M7 R16). */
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
   * cron repair pass retries those later.
   */
  async resolveAddress(latitude: number | null, longitude: number | null): Promise<number | null> {
    return geocodeAddress(this.bestEffortDb, latitude, longitude, {
      baseUrl: this.geocoderBaseUrl,
      beforeRequest: () => this.beforeGeocodeRequest(),
    });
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
    return enrichDriveElevations(this.bestEffortDb, driveId, this.elevationBaseUrl);
  }

  // ---- geofences ----

  private async geofences(): Promise<GeofenceLike[]> {
    const rows = await this.db.prepare("SELECT id, latitude, longitude, radius FROM geofences").all<GeofenceLike>();
    return rows.results;
  }

  /** The places containing each point, with the places loaded once (review L5). */
  private async geofencesForPoints(
    points: { latitude: number | null; longitude: number | null }[],
  ): Promise<(number | null)[]> {
    const located = points.some((p) => p.latitude != null && p.longitude != null);
    const all = located ? await this.geofences() : [];
    return points.map((point) =>
      point.latitude == null || point.longitude == null || all.length === 0
        ? null
        : (findGeofence(point, all)?.id ?? null),
    );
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
