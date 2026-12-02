/**
 * Hand-written PostgreSQL backups for the backup-import specs — no real data.
 *
 * Laid out the way `pg_dump` writes a plain dump: comments, DDL, then one COPY
 * block per table in name order, then `setval` lines and constraints. Fields are
 * COPY text: `\N` is NULL.
 *
 * `pgBackup()` builds the same history under two naming schemes, so the specs
 * can show that detection goes by columns, not by table names:
 *
 * - car 1: an 11 km drive (10 samples a minute apart, trip 1), then parked
 *   samples, then an AC charging session (6 readings, 11 kW, 0 -> 2.5 kWh);
 *   later a second short drive (trip 2). Software version changes once.
 * - car 2: one drive of its own, to be told apart.
 */

export const BACKUP_VIN_1 = "5YJ3E7EB2LF000101";
export const BACKUP_VIN_2 = "LRW3E7FS9NC000102";
/** 2025-03-04 08:00:00 UTC. */
export const BACKUP_START = Date.UTC(2025, 2, 4, 8, 0, 0);

const N = "\\N";

function ts(ms: number): string {
  return new Date(ms).toISOString().replace("T", " ").replace("Z", "");
}

function copy(table: string, columns: string[], rows: (string | number | null)[][]): string {
  const lines = rows.map((row) => {
    if (row.length !== columns.length) throw new Error(`${table}: ${row.length} fields for ${columns.length} columns`);
    return row.map((field) => (field === null ? N : String(field))).join("\t");
  });
  return [`COPY public.${table} (${columns.join(", ")}) FROM stdin;`, ...lines, "\\.", "", ""].join("\n");
}

export interface BackupNames {
  cars: string;
  samples: string;
  trips: string;
  readings: string;
  sessions: string;
  versions: string;
  /** Column in the readings table that points at a session. */
  sessionColumn: string;
}

export const COMMON_NAMES: BackupNames = {
  cars: "cars",
  samples: "positions",
  trips: "drives",
  readings: "charges",
  sessions: "charging_processes",
  versions: "updates",
  sessionColumn: "charging_process_id",
};

export const OTHER_NAMES: BackupNames = {
  cars: "vehicle",
  samples: "telemetry",
  trips: "trip",
  readings: "charge_log",
  sessions: "charge_session",
  versions: "firmware",
  sessionColumn: "charge_session_id",
};

const MIN = 60_000;

export function pgBackup(names: BackupNames = COMMON_NAMES): string {
  const t0 = BACKUP_START;
  const samples: (string | number | null)[][] = [];
  let id = 1;
  const sample = (car: number, trip: number | null, at: number, lat: number, speed: number, odo: number, soc: number) =>
    samples.push([
      id++,
      car,
      trip,
      ts(at),
      lat.toFixed(6),
      "13.400000",
      speed,
      trip ? 15 : 0,
      odo.toFixed(2),
      soc,
      (soc * 4.5).toFixed(1),
      8.5,
      "t",
      2.9,
      2.9,
      2.9,
      2.9,
    ]);

  // car 1, trip 1: ten samples a minute apart, ~1.1 km each
  for (let i = 0; i < 10; i++) sample(1, 1, t0 + i * MIN, 52.5 + i * 0.01, 66, 1000 + i * 1.1, 80 - i);
  // car 2, trip 3 (interleaved in time, as a shared logger writes it)
  for (let i = 0; i < 5; i++) sample(2, 3, t0 + 30_000 + i * MIN, 48.1 + i * 0.01, 50, 500 + i * 0.9, 60);
  // car 1 parked, then charging there (an hour later)
  sample(1, null, t0 + 20 * MIN, 52.59, 0, 1009.9, 71);
  sample(1, null, t0 + 60 * MIN, 52.59, 0, 1009.9, 71);
  // car 1, trip 2: three hours later
  for (let i = 0; i < 4; i++) sample(1, 2, t0 + 240 * MIN + i * MIN, 52.59 - i * 0.01, 60, 1009.9 + i * 1.0, 75 - i);

  const readings: (string | number | null)[][] = [];
  for (let i = 0; i < 6; i++) {
    const power = i === 5 ? 0 : 11;
    readings.push([
      100 + i,
      ts(t0 + 61 * MIN + i * 5 * MIN),
      1,
      71 + i,
      (i * 0.5).toFixed(2),
      power ? 16 : 0,
      3,
      16,
      power,
      230,
      "f",
      "IEC",
      (320 + i * 2).toFixed(1),
      9.0,
    ]);
  }

  return [
    "--",
    "-- PostgreSQL database dump",
    "--",
    "",
    "SET statement_timeout = 0;",
    "SET client_encoding = 'UTF8';",
    "",
    ...[names.cars, names.readings, names.sessions, names.trips, names.versions, names.samples]
      .sort()
      .map((table) => `CREATE TABLE public.${table} (\n    id integer NOT NULL\n);\n`),
    ...[
      [
        names.cars,
        copy(
          names.cars,
          ["id", "name", "vin", "trim_badging", "exterior_color", "wheel_type", "inserted_at"],
          [
            [1, "Blue", BACKUP_VIN_1, "74D", "DeepBlue", "Pinwheel18", ts(t0 - 86_400_000)],
            [2, "Grey", BACKUP_VIN_2, N, N, N, ts(t0 - 86_400_000)],
          ],
        ),
      ],
      [
        names.readings,
        copy(
          names.readings,
          [
            "id",
            "date",
            names.sessionColumn,
            "battery_level",
            "charge_energy_added",
            "charger_actual_current",
            "charger_phases",
            "charger_pilot_current",
            "charger_power",
            "charger_voltage",
            "fast_charger_present",
            "conn_charge_cable",
            "rated_battery_range_km",
            "outside_temp",
          ],
          readings,
        ),
      ],
      [
        names.sessions,
        copy(
          names.sessions,
          ["id", "car_id", "start_date", "end_date", "charge_energy_added"],
          [[1, 1, ts(t0 + 61 * MIN), ts(t0 + 86 * MIN), "2.50"]],
        ),
      ],
      [
        names.trips,
        copy(
          names.trips,
          ["id", "car_id", "start_date", "end_date", "distance"],
          [
            [1, 1, ts(t0), ts(t0 + 9 * MIN), "9.90"],
            [2, 1, ts(t0 + 240 * MIN), ts(t0 + 243 * MIN), "3.00"],
            [3, 2, ts(t0 + 30_000), ts(t0 + 30_000 + 4 * MIN), "3.60"],
          ],
        ),
      ],
      [
        names.versions,
        copy(
          names.versions,
          ["id", "car_id", "start_date", "end_date", "version"],
          [
            [1, 1, ts(t0 - 86_400_000), ts(t0 + 100 * MIN), "2025.2.6 abc123"],
            [2, 1, ts(t0 + 100 * MIN), N, "2025.8.3 def456"],
          ],
        ),
      ],
      [
        names.samples,
        copy(
          names.samples,
          [
            "id",
            "car_id",
            `${names.trips === "trip" ? "trip" : "drive"}_id`,
            "date",
            "latitude",
            "longitude",
            "speed",
            "power",
            "odometer",
            "battery_level",
            "rated_battery_range_km",
            "outside_temp",
            "is_climate_on",
            "tpms_pressure_fl",
            "tpms_pressure_fr",
            "tpms_pressure_rl",
            "tpms_pressure_rr",
          ],
          samples,
        ),
      ],
    ]
      .sort((a, b) => a[0]!.localeCompare(b[0]!))
      .map(([, block]) => block),
    `SELECT pg_catalog.setval('public.${names.samples}_id_seq', ${id}, true);`,
    "",
    "--",
    "-- PostgreSQL database dump complete",
    "--",
    "",
  ].join("\n");
}
