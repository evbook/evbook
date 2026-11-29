import { haversineMeters } from "@shared/geofence";
import type { TESLAMATE_TABLES } from "./adapters/teslamate";
import { BatchWriter, lit } from "./batchWriter";
import type { CopyColumns } from "./pgdump";
import type { SqlDatabase } from "../../platform/ports";

/**
 * The TeslaMate import's state, and the mapping from each of TeslaMate's tables
 * onto EVBook's — `teslamate.ts` decides which table is written when.
 */

export type Table = (typeof TESLAMATE_TABLES)[number];

export interface CarPlan {
  /** TeslaMate's car id. */
  tmId: number;
  carId: number;
  vin: string;
  /** This import's bookkeeping row for the car. */
  importId: number;
  /** EVBook's first reading of the car; null when it had none. */
  cutoffAt: number | null;
  created: boolean;
}

export interface TeslaMateCounts {
  drives: number;
  chargingProcesses: number;
  charges: number;
  positions: number;
  states: number;
  updates: number;
  addresses: number;
  geofences: number;
  skippedOverlapping: number;
  skippedUnfinished: number;
  distanceKm: number;
  energyAddedKwh: number;
  firstAt: number | null;
  lastAt: number | null;
  /** Rows of earlier TeslaMate imports this one superseded. */
  replacedRows: number;
}

type CountKey = Exclude<keyof TeslaMateCounts, "firstAt" | "lastAt">;

export interface TeslaMateState {
  phase: "purge" | "tables" | "finish" | "done";
  label: string;
  since: number | null;
  until: number | null;
  cars: CarPlan[];
  /** Earlier imports of these cars still to be removed. */
  purge: number[];
  done: Table[];
  /** The table under way and how many of its rows are committed. */
  current: { table: Table; rows: number } | null;
  /** Streams read so far — a sanity limit, and what the progress bar leans on. */
  passes: number;
  /** TeslaMate id -> EVBook id, as strings for structured clone friendliness. */
  addresses: Record<string, number>;
  geofences: Record<string, number>;
  drives: Record<string, number>;
  processes: Record<string, number>;
  /** TeslaMate charging session id -> TeslaMate car id, for the charges. */
  processCars: Record<string, number>;
  /** Byte offsets of the blocks, once seen — the progress bar's yardstick. */
  blocks: Partial<Record<Table, { start: number; end: number | null }>>;
  counts: TeslaMateCounts;
  /** The same counts per car, keyed by the car's import id. */
  carCounts: Record<string, TeslaMateCounts>;
}

export function emptyCounts(): TeslaMateCounts {
  return {
    drives: 0,
    chargingProcesses: 0,
    charges: 0,
    positions: 0,
    states: 0,
    updates: 0,
    addresses: 0,
    geofences: 0,
    skippedOverlapping: 0,
    skippedUnfinished: 0,
    distanceKm: 0,
    energyAddedKwh: 0,
    firstAt: null,
    lastAt: null,
    replacedRows: 0,
  };
}

type Fields = (string | null)[];

/** Maps one table's rows onto EVBook's, batching, and advances the cursor on every commit. */
export class TableWriter {
  /** Rows of the block handled so far, written or skipped. */
  private handled: number;
  private readonly batch: BatchWriter;
  /** Set after a batch commits, so the caller knows it may stop. */
  committed = false;
  private readonly cars: Map<number, CarPlan>;

  constructor(
    private readonly db: SqlDatabase,
    private readonly state: TeslaMateState,
    readonly table: Table,
    private readonly columns: CopyColumns,
    /** Commit after this many rows regardless — small slices for the specs. */
    private readonly batchRows?: number,
  ) {
    this.handled = state.current?.rows ?? 0;
    this.cars = new Map(state.cars.map((car) => [car.tmId, car]));
    this.batch = new BatchWriter(db);
  }

  private sinceFlush = 0;

  async add(fields: Fields): Promise<void> {
    this.committed = false;
    this.handled++;
    this.sinceFlush++;
    switch (this.table) {
      case "addresses":
        this.address(fields);
        break;
      case "geofences":
        await this.geofence(fields);
        break;
      case "drives":
        this.drive(fields);
        break;
      case "charging_processes":
        this.process(fields);
        break;
      case "states":
        this.stateRow(fields);
        break;
      case "updates":
        this.update(fields);
        break;
      case "positions":
        this.position(fields);
        break;
      case "charges":
        this.charge(fields);
        break;
    }
    if (this.batch.full || (this.batchRows !== undefined && this.sinceFlush >= this.batchRows)) {
      await this.flush();
    }
  }

  /** Commits whatever is pending and moves the cursor past it. */
  async flush(): Promise<void> {
    await this.batch.flush();
    this.sinceFlush = 0;
    this.state.current = { table: this.table, rows: this.handled };
    this.committed = true;
  }

  // -- helpers --

  private car(fields: Fields): CarPlan | null {
    const tmCar = this.columns.int(fields, "car_id");
    return tmCar === null ? null : (this.cars.get(tmCar) ?? null);
  }

  /** Inside the requested window, by the event's start. */
  private inWindow(at: number): boolean {
    return (
      (this.state.since === null || at >= this.state.since) && (this.state.until === null || at <= this.state.until)
    );
  }

  /**
   * Whether an event belongs in the import: finished, inside the window, and
   * entirely before EVBook's own history of the car began.
   */
  private admit(car: CarPlan, start: number | null, end: number | null, counted: boolean): boolean {
    if (start === null || !this.inWindow(start)) return false;
    if (car.cutoffAt !== null && (start >= car.cutoffAt || (end !== null && end > car.cutoffAt))) {
      if (counted) this.bump(car, "skippedOverlapping", 1);
      return false;
    }
    if (end === null) {
      if (counted) this.bump(car, "skippedUnfinished", 1);
      return false;
    }
    return true;
  }

  /**
   * Counts go both to the whole job and to the car's own import row — once the
   * batch carrying the row has committed, so they never run ahead of the data.
   */
  private bump(car: CarPlan | null, key: CountKey, by: number): void {
    this.batch.afterCommit(() => {
      this.state.counts[key] += by;
      if (car) (this.state.carCounts[String(car.importId)] ??= emptyCounts())[key] += by;
    });
  }

  private span(car: CarPlan, start: number, end: number | null): void {
    this.batch.afterCommit(() => {
      for (const counts of [this.state.counts, (this.state.carCounts[String(car.importId)] ??= emptyCounts())]) {
        counts.firstAt = counts.firstAt === null ? start : Math.min(counts.firstAt, start);
        const last = end ?? start;
        counts.lastAt = counts.lastAt === null ? last : Math.max(counts.lastAt, last);
      }
    });
  }

  private mapped(map: Record<string, number>, fields: Fields, column: string): number | null {
    const id = this.columns.int(fields, column);
    return id === null ? null : (map[String(id)] ?? null);
  }

  // -- tables --

  private address(f: Fields): void {
    const c = this.columns;
    const id = c.int(f, "id");
    if (id === null) return;
    const now = Date.now();
    this.bump(null, "addresses", 1);
    this.batch.returningInsert(
      "INSERT INTO addresses (osm_id, osm_type, display_name, name, house_number, road, neighbourhood, city, county, " +
        "postcode, state, state_district, country, latitude, longitude, raw, inserted_at, updated_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (osm_id, osm_type) DO UPDATE SET updated_at = addresses.updated_at",
      [
        c.int(f, "osm_id"),
        c.text(f, "osm_type"),
        c.text(f, "display_name"),
        c.text(f, "name"),
        c.text(f, "house_number"),
        c.text(f, "road"),
        c.text(f, "neighbourhood"),
        c.text(f, "city"),
        c.text(f, "county"),
        c.text(f, "postcode"),
        c.text(f, "state"),
        c.text(f, "state_district"),
        c.text(f, "country"),
        c.num(f, "latitude"),
        c.num(f, "longitude"),
        c.text(f, "raw"),
        c.date(f, "inserted_at") ?? now,
        c.date(f, "updated_at") ?? now,
      ],
      this.state.addresses,
      id,
    );
  }

  private existingGeofences: { id: number; name: string; latitude: number; longitude: number }[] | null = null;

  private async geofence(f: Fields): Promise<void> {
    const c = this.columns;
    const id = c.int(f, "id");
    const name = c.text(f, "name");
    const latitude = c.num(f, "latitude");
    const longitude = c.num(f, "longitude");
    if (id === null || !name || latitude === null || longitude === null) return;

    // A geofence is settings, not history: reuse one EVBook already has for the
    // same place rather than doubling it on every import.
    this.existingGeofences ??= (
      await this.db.prepare("SELECT id, name, latitude, longitude FROM geofences").all<{
        id: number;
        name: string;
        latitude: number;
        longitude: number;
      }>()
    ).results;
    const same = this.existingGeofences.find(
      (g) =>
        g.name.toLowerCase() === name.toLowerCase() &&
        haversineMeters(g.latitude, g.longitude, latitude, longitude) < 100,
    );
    if (same) {
      this.state.geofences[String(id)] = same.id;
      return;
    }

    const billing = c.text(f, "billing_type") === "per_minute" ? "per_minute" : "per_kwh";
    const fee = c.num(f, "session_fee");
    const now = Date.now();
    this.bump(null, "geofences", 1);
    this.batch.returningInsert(
      "INSERT INTO geofences (name, latitude, longitude, radius, billing_type, cost_per_unit, session_fee_cents, " +
        "inserted_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        name,
        latitude,
        longitude,
        Math.min(4999, Math.max(1, c.int(f, "radius") ?? 50)),
        billing,
        c.num(f, "cost_per_unit"),
        fee === null ? null : Math.round(fee * 100),
        c.date(f, "inserted_at") ?? now,
        c.date(f, "updated_at") ?? now,
      ],
      this.state.geofences,
      id,
    );
  }

  private drive(f: Fields): void {
    const c = this.columns;
    const id = c.int(f, "id");
    const car = this.car(f);
    if (id === null || !car) return;
    const start = c.date(f, "start_date");
    const end = c.date(f, "end_date");
    if (!this.admit(car, start, end, true)) return;
    this.span(car, start!, end);
    this.bump(car, "drives", 1);
    this.bump(car, "distanceKm", c.num(f, "distance") ?? 0);
    this.batch.returningInsert(
      "INSERT INTO drives (car_id, start_date_at, end_date_at, distance, duration_min, speed_max, power_max, power_min, " +
        "start_km, end_km, outside_temp_avg, inside_temp_avg, start_ideal_range_km, end_ideal_range_km, " +
        "start_rated_range_km, end_rated_range_km, start_address_id, end_address_id, start_geofence_id, " +
        "end_geofence_id, import_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        car.carId,
        start,
        end,
        c.num(f, "distance"),
        c.int(f, "duration_min"),
        c.int(f, "speed_max"),
        c.int(f, "power_max"),
        c.int(f, "power_min"),
        c.num(f, "start_km"),
        c.num(f, "end_km"),
        c.num(f, "outside_temp_avg"),
        c.num(f, "inside_temp_avg"),
        c.num(f, "start_ideal_range_km"),
        c.num(f, "end_ideal_range_km"),
        c.num(f, "start_rated_range_km"),
        c.num(f, "end_rated_range_km"),
        this.mapped(this.state.addresses, f, "start_address_id"),
        this.mapped(this.state.addresses, f, "end_address_id"),
        this.mapped(this.state.geofences, f, "start_geofence_id"),
        this.mapped(this.state.geofences, f, "end_geofence_id"),
        car.importId,
      ],
      this.state.drives,
      id,
    );
  }

  private process(f: Fields): void {
    const c = this.columns;
    const id = c.int(f, "id");
    const car = this.car(f);
    if (id === null || !car) return;
    const start = c.date(f, "start_date");
    const end = c.date(f, "end_date");
    if (!this.admit(car, start, end, true)) return;
    this.span(car, start!, end);
    this.state.processCars[String(id)] = car.tmId;
    this.bump(car, "chargingProcesses", 1);
    this.bump(car, "energyAddedKwh", c.num(f, "charge_energy_added") ?? 0);
    const cost = c.num(f, "cost");
    this.batch.returningInsert(
      "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, charge_energy_used, " +
        "duration_min, start_battery_level, end_battery_level, start_ideal_range_km, end_ideal_range_km, " +
        "start_rated_range_km, end_rated_range_km, outside_temp_avg, cost_cents, cost_source, address_id, geofence_id, " +
        "import_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        car.carId,
        start,
        end,
        c.num(f, "charge_energy_added"),
        c.num(f, "charge_energy_used"),
        c.int(f, "duration_min"),
        c.int(f, "start_battery_level"),
        c.int(f, "end_battery_level"),
        c.num(f, "start_ideal_range_km"),
        c.num(f, "end_ideal_range_km"),
        c.num(f, "start_rated_range_km"),
        c.num(f, "end_rated_range_km"),
        c.num(f, "outside_temp_avg"),
        cost === null ? null : Math.round(cost * 100),
        // The owner's own figure from TeslaMate. As 'legacy' a later repricing
        // keeps it unless a tariff reproduces it (db/pricing.ts).
        cost === null ? null : "legacy",
        this.mapped(this.state.addresses, f, "address_id"),
        this.mapped(this.state.geofences, f, "geofence_id"),
        car.importId,
      ],
      this.state.processes,
      id,
    );
  }

  /** States and updates: a period, clipped to EVBook's first reading. */
  private period(f: Fields): { car: CarPlan; start: number; end: number } | null {
    const car = this.car(f);
    if (!car) return null;
    const start = this.columns.date(f, "start_date");
    let end = this.columns.date(f, "end_date");
    if (start === null || !this.inWindow(start)) return null;
    if (car.cutoffAt !== null) {
      if (start >= car.cutoffAt) return null;
      // TeslaMate's last state is still open when the backup is taken.
      end = end === null ? car.cutoffAt : Math.min(end, car.cutoffAt);
    }
    if (end === null || end < start) return null;
    return { car, start, end };
  }

  private stateRow(f: Fields): void {
    const value = this.columns.text(f, "state");
    if (value !== "online" && value !== "asleep" && value !== "offline") return;
    const period = this.period(f);
    if (!period) return;
    this.span(period.car, period.start, period.end);
    this.bump(period.car, "states", 1);
    this.batch.multiInsert(
      "INSERT INTO states (car_id, state, start_date_at, end_date_at, import_id) VALUES ",
      `(${[period.car.carId, value, period.start, period.end, period.car.importId].map(lit).join(",")})`,
    );
  }

  private update(f: Fields): void {
    const period = this.period(f);
    if (!period) return;
    this.bump(period.car, "updates", 1);
    this.batch.multiInsert(
      "INSERT INTO updates (car_id, start_date_at, end_date_at, version, import_id) VALUES ",
      `(${[period.car.carId, period.start, period.end, this.columns.text(f, "version"), period.car.importId]
        .map(lit)
        .join(",")})`,
    );
  }

  private position(f: Fields): void {
    const c = this.columns;
    const car = this.car(f);
    if (!car) return;
    const at = c.date(f, "date");
    if (at === null) return;
    const tmDrive = c.int(f, "drive_id");
    let driveId: number | null = null;
    if (tmDrive !== null) {
      // A position of a drive that was left out goes with it.
      driveId = this.state.drives[String(tmDrive)] ?? null;
      if (driveId === null) return;
    } else if (!this.inWindow(at) || (car.cutoffAt !== null && at >= car.cutoffAt)) {
      return;
    }
    this.bump(car, "positions", 1);
    const values = [
      car.carId,
      driveId,
      at,
      c.num(f, "latitude"),
      c.num(f, "longitude"),
      c.int(f, "speed"),
      c.int(f, "power"),
      c.num(f, "odometer"),
      c.int(f, "elevation"),
      c.num(f, "ideal_battery_range_km"),
      c.num(f, "rated_battery_range_km"),
      c.num(f, "est_battery_range_km"),
      c.int(f, "battery_level"),
      c.int(f, "usable_battery_level"),
      c.num(f, "outside_temp"),
      c.num(f, "inside_temp"),
      c.int(f, "fan_status"),
      c.num(f, "driver_temp_setting"),
      c.num(f, "passenger_temp_setting"),
      c.bool(f, "is_climate_on"),
      c.bool(f, "is_rear_defroster_on"),
      c.bool(f, "is_front_defroster_on"),
      c.bool(f, "battery_heater"),
      c.bool(f, "battery_heater_on"),
      c.bool(f, "battery_heater_no_power"),
      c.num(f, "tpms_pressure_fl"),
      c.num(f, "tpms_pressure_fr"),
      c.num(f, "tpms_pressure_rl"),
      c.num(f, "tpms_pressure_rr"),
      car.importId,
    ];
    this.batch.multiInsert(
      "INSERT INTO positions (car_id, drive_id, date_at, latitude, longitude, speed, power, odometer, elevation, " +
        "ideal_battery_range_km, rated_battery_range_km, est_battery_range_km, battery_level, usable_battery_level, " +
        "outside_temp, inside_temp, fan_status, driver_temp_setting, passenger_temp_setting, is_climate_on, " +
        "is_rear_defroster_on, is_front_defroster_on, battery_heater, battery_heater_on, battery_heater_no_power, " +
        "tpms_pressure_fl, tpms_pressure_fr, tpms_pressure_rl, tpms_pressure_rr, import_id) VALUES ",
      `(${values.map(lit).join(",")})`,
    );
  }

  private charge(f: Fields): void {
    const c = this.columns;
    const tmProcess = c.int(f, "charging_process_id");
    const process = tmProcess === null ? null : (this.state.processes[String(tmProcess)] ?? null);
    const at = c.date(f, "date");
    if (process === null || at === null) return;
    // Charges carry no car; the session they belong to says whose they are.
    const car = this.state.cars.find((plan) => plan.tmId === this.state.processCars[String(tmProcess)]);
    const importId = car?.importId ?? null;
    if (car) this.bump(car, "charges", 1);
    const values = [
      process,
      at,
      c.int(f, "battery_level"),
      c.int(f, "usable_battery_level"),
      // TeslaMate never stores these empty; a column an old layout lacks stays unknown.
      c.num(f, "charge_energy_added"),
      c.int(f, "charger_power"),
      c.int(f, "charger_voltage"),
      c.int(f, "charger_actual_current"),
      c.int(f, "charger_phases"),
      c.int(f, "charger_pilot_current"),
      c.text(f, "conn_charge_cable"),
      c.bool(f, "fast_charger_present"),
      c.text(f, "fast_charger_brand"),
      c.text(f, "fast_charger_type"),
      c.num(f, "ideal_battery_range_km") ?? c.num(f, "rated_battery_range_km"),
      c.num(f, "rated_battery_range_km"),
      c.bool(f, "not_enough_power_to_heat"),
      c.bool(f, "battery_heater"),
      c.bool(f, "battery_heater_on"),
      c.bool(f, "battery_heater_no_power"),
      c.num(f, "outside_temp"),
      importId,
    ];
    this.batch.multiInsert(
      "INSERT INTO charges (charging_process_id, date_at, battery_level, usable_battery_level, charge_energy_added, " +
        "charger_power, charger_voltage, charger_actual_current, charger_phases, charger_pilot_current, " +
        "conn_charge_cable, fast_charger_present, fast_charger_brand, fast_charger_type, ideal_battery_range_km, " +
        "rated_battery_range_km, not_enough_power_to_heat, battery_heater, battery_heater_on, " +
        "battery_heater_no_power, outside_temp, import_id) VALUES ",
      `(${values.map(lit).join(",")})`,
    );
  }
}
