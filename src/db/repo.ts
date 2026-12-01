import type { CarAttrs, ChargeAttrs, PositionAttrs } from "../core/tesla/payload";
import type { TyreAttrs } from "../core/tesla/tyres";
import { estimateDriveOrigin, type ParkedPoint } from "../core/driveOrigin";
import { findGeofence, type GeofenceLike } from "@shared/geofence";
import { geocodeAddress } from "./geocode";
import { enrichDriveElevations } from "./terrain";
import type { SqlDatabase } from "../platform/ports";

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

  /** Make `state` the car's current `states` row from `at`. */
  async startState(_state: "online" | "asleep" | "offline", _at: number): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  // ---- car ----

  /** Fill in the descriptive `cars` columns a reading carries. */
  async updateCar(_attrs: CarAttrs): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /** The car's `car_settings` row. */
  async getCarSettings(): Promise<{
    enabled: boolean;
    suspend_min: number;
    suspend_after_idle_min: number;
    req_not_unlocked: boolean;
    free_supercharging: boolean;
  }> {
    throw new Error("clean-room: not implemented");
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
   * Close a drive and fill in its totals, or delete it when it is not a real
   * drive. `seenAt` is the last reading that still showed it driving.
   */
  async closeDrive(
    _driveId: number,
    _seenAt?: number,
  ): Promise<{ deleted: boolean; distance: number | null; durationMin: number | null }> {
    throw new Error("clean-room: not implemented");
  }

  // ---- charging ----

  /**
   * Open a `charging_processes` row at `at`, with its own position row and,
   * when given, its first `charges` row; returns its id. `quietAt` is the last
   * reading that showed the car not charging.
   */
  async openChargingProcess(
    _at: number,
    _position: PositionAttrs,
    _quietAt: number | null = null,
    _firstCharge?: ChargeAttrs,
  ): Promise<number> {
    throw new Error("clean-room: not implemented");
  }

  /** Add `charges` rows to a session. */
  async insertCharges(_sessionId: number, _rows: ChargeAttrs[]): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /**
   * Close a session and fill in its totals; `seenAt` is the last reading that
   * still showed it charging. `price` false leaves the pricing to the caller.
   */
  async completeChargingProcess(
    _sessionId: number,
    _seenAt?: number,
    _price = true,
  ): Promise<{ energyAdded: number | null; durationMin: number | null }> {
    throw new Error("clean-room: not implemented");
  }

  /** Write a whole session after the fact, at `at`, from a position and its `charges` rows. */
  async synthesizeChargingProcess(_position: PositionAttrs, _charges: ChargeAttrs[], _at: number): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /** Recompute the car's `cars.efficiency` from its sessions. */
  async recalculateEfficiency(): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  // ---- updates ----

  /** Open an `updates` row starting at `at`; returns its id. */
  async openUpdate(_at: number): Promise<number> {
    throw new Error("clean-room: not implemented");
  }

  /** Close an `updates` row at `at` with the version installed. */
  async finishUpdate(_updateId: number, _version: string | null, _at: number): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /** Remove an `updates` row for an update that did not happen. */
  async cancelUpdate(_updateId: number): Promise<void> {
    throw new Error("clean-room: not implemented");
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
    return geocodeAddress(this.db, latitude, longitude, {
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
