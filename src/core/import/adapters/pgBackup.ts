import { mergeTracks, type MergeTrack, type TimedRow } from "../merge";
import { parseDumpTimestamp, readDump, type TableHeader } from "../sqldump";
import { carTypeFromVin, findVin } from "../../../../shared/vin";
import { MILES_PER_KM } from "../../../../shared/units";
import type { VehicleData } from "../../tesla/wire";
import type { ImportBundle, ImportSnapshot, ReplaySource, SnapshotOptions, SourceDetection } from "../types";

/**
 * A PostgreSQL backup made by a self-hosted car logger: a plain `pg_dump`
 * (`.sql`, `.bck`, or either gzipped).
 *
 * No particular program's schema is assumed. The adapter reads every table's
 * column list and works out what each table holds from the columns alone:
 *
 * | Role | Recognised by |
 * |---|---|
 * | samples | a time column, `latitude` and `longitude`, and at least one of speed, odometer or battery level |
 * | charger readings | a time column, a battery level and a charger power or energy-added column, no coordinates |
 * | cars | a `vin` column |
 * | software versions | a `version` column and a start time |
 *
 * Rows belong to a car through a `car_id` (or `vehicle_id`) column, directly or
 * through the session a charger reading points at (`<session>_id`, matched to
 * the table named after it). Distances are kilometres unless their columns end
 * in `_mi`; temperatures are Celsius; times without a zone are UTC.
 *
 * What the backup does not say, and what the adapter infers instead:
 *
 * | Tesla field | Inferred from |
 * |---|---|
 * | `shift_state` | `D` while a sample belongs to a trip (`drive_id`, `trip_id`); `P` a second after the trip's last sample. Without a trip column: moving means `D`. |
 * | `charging_state` | `Charging` while the charger delivers power, `Starting` before it does, `Complete` after; `Disconnected` a second after the session's last reading. |
 *
 * The backup's own drive and charge summaries are not read: the samples are
 * replayed through EVBook's state machine, which builds its own.
 */

/** A column the adapter reads, with the distance unit its name carries. */
interface Column {
  index: number;
  miles: boolean;
}

interface TrackLayout {
  table: string;
  time: number;
  car: number;
  trip: number;
  lat: number;
  lon: number;
  speed: Column | null;
  power: number;
  odometer: Column | null;
  level: number;
  usable: number;
  rated: Column | null;
  ideal: Column | null;
  est: Column | null;
  outside: number;
  inside: number;
  climate: number;
  tpms: [number, number, number, number];
}

interface ChargeLayout {
  table: string;
  time: number;
  car: number;
  session: number;
  /** Name of the session column, e.g. `session_id`. */
  sessionColumn: string | null;
  /** Table the session column points at, whose rows carry the car. */
  sessionTable: string | null;
  level: number;
  usable: number;
  energy: number;
  current: number;
  phases: number;
  pilot: number;
  power: number;
  voltage: number;
  fastPresent: number;
  fastBrand: number;
  fastType: number;
  cable: number;
  rated: Column | null;
  ideal: Column | null;
  outside: number;
  heaterOn: number;
}

interface VersionLayout {
  table: string;
  time: number;
  car: number;
  version: number;
}

interface CarRow {
  id: string | null;
  vin: string;
  name: string | null;
  trim: string | null;
  color: string | null;
  wheels: string | null;
}

interface Survey {
  /** The dump file inside the bundle. */
  path: string;
  tables: TableHeader[];
  track: TrackLayout | null;
  charges: ChargeLayout | null;
  versions: VersionLayout | null;
  cars: CarRow[];
  /** `table -> row id -> car id`, for every table that links rows to cars. */
  owners: Map<string, Map<string, string>>;
}

const TIME_COLUMNS = ["date", "timestamp", "recorded_at", "sampled_at", "time", "created_at"];
const START_COLUMNS = ["start_date", "started_at", "start_time", "date", "inserted_at", "created_at"];
const CAR_COLUMNS = ["car_id", "vehicle_id"];
const TRIP_COLUMNS = ["drive_id", "trip_id", "journey_id"];

function find(columns: string[], ...names: string[]): number {
  for (const name of names) {
    const index = columns.indexOf(name);
    if (index !== -1) return index;
  }
  return -1;
}

/** A distance column under its base name or with a `_km`/`_mi` suffix. */
function distance(columns: string[], ...bases: string[]): Column | null {
  for (const base of bases) {
    for (const [suffix, miles] of [
      ["", false],
      ["_km", false],
      ["_mi", true],
      ["_miles", true],
    ] as const) {
      const index = columns.indexOf(base + suffix);
      if (index !== -1) return { index, miles };
    }
  }
  return null;
}

function trackLayout(header: TableHeader): TrackLayout | null {
  const c = header.columns;
  const time = find(c, ...TIME_COLUMNS);
  const lat = find(c, "latitude", "lat");
  const lon = find(c, "longitude", "lon", "lng");
  if (time === -1 || lat === -1 || lon === -1) return null;
  const speed = distance(c, "speed");
  const odometer = distance(c, "odometer");
  const level = find(c, "battery_level", "soc");
  if (!speed && !odometer && level === -1) return null;
  return {
    table: header.table,
    time,
    car: find(c, ...CAR_COLUMNS),
    trip: find(c, ...TRIP_COLUMNS),
    lat,
    lon,
    speed,
    power: find(c, "power", "power_kw"),
    odometer,
    level,
    usable: find(c, "usable_battery_level"),
    rated: distance(c, "rated_battery_range", "rated_range", "battery_range"),
    ideal: distance(c, "ideal_battery_range", "ideal_range"),
    est: distance(c, "est_battery_range", "estimated_range"),
    outside: find(c, "outside_temp", "outside_temperature"),
    inside: find(c, "inside_temp", "inside_temperature"),
    climate: find(c, "is_climate_on", "climate_on"),
    tpms: [
      find(c, "tpms_pressure_fl"),
      find(c, "tpms_pressure_fr"),
      find(c, "tpms_pressure_rl"),
      find(c, "tpms_pressure_rr"),
    ],
  };
}

function chargeLayout(header: TableHeader): ChargeLayout | null {
  const c = header.columns;
  const time = find(c, ...TIME_COLUMNS);
  const level = find(c, "battery_level", "soc");
  const power = find(c, "charger_power");
  const energy = find(c, "charge_energy_added", "energy_added");
  if (time === -1 || level === -1 || (power === -1 && energy === -1)) return null;
  if (find(c, "latitude", "lat") !== -1) return null;
  const session = c.findIndex(
    (column) => column.endsWith("_id") && !CAR_COLUMNS.includes(column) && /charg|session/.test(column),
  );
  return {
    table: header.table,
    time,
    car: find(c, ...CAR_COLUMNS),
    session,
    sessionColumn: session === -1 ? null : c[session]!,
    sessionTable: null,
    level,
    usable: find(c, "usable_battery_level"),
    energy,
    current: find(c, "charger_actual_current", "charger_current"),
    phases: find(c, "charger_phases"),
    pilot: find(c, "charger_pilot_current"),
    power,
    voltage: find(c, "charger_voltage"),
    fastPresent: find(c, "fast_charger_present"),
    fastBrand: find(c, "fast_charger_brand"),
    fastType: find(c, "fast_charger_type"),
    cable: find(c, "conn_charge_cable"),
    rated: distance(c, "rated_battery_range", "rated_range", "battery_range"),
    ideal: distance(c, "ideal_battery_range", "ideal_range"),
    outside: find(c, "outside_temp", "outside_temperature"),
    heaterOn: find(c, "battery_heater_on"),
  };
}

function versionLayout(header: TableHeader): VersionLayout | null {
  const c = header.columns;
  const version = find(c, "version", "software_version", "car_version");
  const time = find(c, ...START_COLUMNS);
  if (version === -1 || time === -1 || find(c, "vin") !== -1) return null;
  return { table: header.table, time, car: find(c, ...CAR_COLUMNS), version };
}

/** How many columns a layout recognised — the tie-break between candidate tables. */
function richness(layout: object): number {
  return Object.values(layout).filter((value) => value !== -1 && value !== null).length;
}

/** Entries worth surveying: dumps by extension, or the only file there is. */
async function candidatePaths(bundle: ImportBundle): Promise<string[]> {
  const entries = await bundle.entries();
  const dumps = entries.filter((entry) => /\.(sql|bck|backup|dump|pgdump|txt)$/.test(entry.name));
  if (dumps.length > 0) return dumps.map((entry) => entry.path);
  return entries.length === 1 ? [entries[0]!.path] : [];
}

const surveys = new WeakMap<ImportBundle, Promise<Survey | null>>();

/** One pass over the dump: every table's columns, plus the small tables' rows. */
function survey(bundle: ImportBundle): Promise<Survey | null> {
  let cached = surveys.get(bundle);
  if (!cached) {
    cached = runSurvey(bundle);
    surveys.set(bundle, cached);
  }
  return cached;
}

async function runSurvey(bundle: ImportBundle): Promise<Survey | null> {
  for (const path of await candidatePaths(bundle)) {
    if (!(await looksLikeDump(bundle, path))) continue;

    const tables: TableHeader[] = [];
    const cars: CarRow[] = [];
    const owners = new Map<string, Map<string, string>>();
    let track: TrackLayout | null = null;
    let charges: ChargeLayout | null = null;
    let versions: VersionLayout | null = null;

    // Rows are decoded for the car table and for tables linking an id to a
    // car (sessions); the bulky sample tables are only looked at by header.
    const wants = (header: TableHeader) => {
      const c = header.columns;
      if (c.includes("vin")) return true;
      if (trackLayout(header) || chargeLayout(header)) return false;
      return c.includes("id") && find(c, ...CAR_COLUMNS) !== -1;
    };

    for await (const event of readDump(bundle.lines(path), wants)) {
      const header = event.header;
      const c = header.columns;
      if (event.kind === "table") {
        tables.push(header);
        const t = trackLayout(header);
        if (t && (!track || richness(t) > richness(track))) track = t;
        const ch = chargeLayout(header);
        if (ch && (!charges || richness(ch) > richness(charges))) charges = ch;
        const v = versionLayout(header);
        if (v && !versions) versions = v;
        continue;
      }
      if (event.kind !== "row") continue;
      const field = (index: number) => (index === -1 ? null : (event.fields[index] ?? null));
      const vinAt = c.indexOf("vin");
      if (vinAt !== -1) {
        const vin = findVin(field(vinAt) ?? "");
        if (vin) {
          cars.push({
            id: field(c.indexOf("id")),
            vin,
            name: field(c.indexOf("name")),
            trim: field(c.indexOf("trim_badging")),
            color: field(c.indexOf("exterior_color")),
            wheels: field(c.indexOf("wheel_type")),
          });
        }
        continue;
      }
      const id = field(c.indexOf("id"));
      const car = field(find(c, ...CAR_COLUMNS));
      if (id === null || car === null) continue;
      let map = owners.get(header.table);
      if (!map) owners.set(header.table, (map = new Map()));
      map.set(id, car);
    }

    if (charges && charges.car === -1 && charges.sessionColumn) {
      const stem = charges.sessionColumn.replace(/_id$/, "");
      charges.sessionTable =
        tables.find((table) => table.table.startsWith(stem) && owners.has(table.table))?.table ?? null;
    }
    if (track) return { path, tables, track, charges, versions, cars, owners };
  }
  return null;
}

async function looksLikeDump(bundle: ImportBundle, path: string): Promise<boolean> {
  let seen = 0;
  for await (const line of bundle.lines(path)) {
    if (line.startsWith("COPY ") || /PostgreSQL database dump/i.test(line)) return true;
    if (++seen > 200) return false;
  }
  return false;
}

export const pgBackupSource: ReplaySource = {
  id: "pg-backup",
  label: "PostgreSQL backup",
  describe: "Plain pg_dump of a self-hosted car logger's database (.sql/.bck, optionally gzipped)",
  howToExport:
    "Make a plain-format backup of the logger's database, e.g. `pg_dump -U <user> <database> > backup.sql`, and pick that file (gzipped is fine).",
  accept: ".sql,.bck,.gz,.dump,.backup",

  async detect(bundle: ImportBundle): Promise<SourceDetection> {
    const found = await survey(bundle);
    if (!found) return { confidence: 0, vin: null, recognised: [], missing: [], notes: [] };
    const notes: string[] = [];
    const recognised = [`${found.track!.table} (samples)`];
    let confidence = 0.6;
    if (found.charges) {
      recognised.push(`${found.charges.table} (charger readings)`);
      confidence += 0.2;
    } else notes.push("no table of charger readings found — charges will not be imported");
    if (found.cars.length > 0) {
      recognised.push(`${tableOf(found, "vin")} (cars)`);
      confidence += 0.15;
    }
    if (found.versions) recognised.push(`${found.versions.table} (software versions)`);
    const cars = found.cars;
    if (cars.length > 1) {
      notes.push(
        `the backup holds ${cars.length} cars (${cars.map((car) => car.vin).join(", ")}) — one is imported at a time`,
      );
    }
    return {
      confidence,
      vin: cars[0]?.vin ?? null,
      vins: cars.map((car) => car.vin),
      recognised,
      missing: [],
      notes,
    };
  },

  async span(bundle: ImportBundle): Promise<{ firstAt: number; lastAt: number } | null> {
    const found = await survey(bundle);
    if (!found?.track) return null;
    let firstAt: number | null = null;
    let lastAt: number | null = null;
    for await (const { at } of readTrack(bundle, found, null)) {
      if (firstAt === null || at < firstAt) firstAt = at;
      if (lastAt === null || at > lastAt) lastAt = at;
    }
    return firstAt === null || lastAt === null ? null : { firstAt, lastAt };
  },

  async *snapshots(bundle: ImportBundle, options: SnapshotOptions): AsyncIterable<ImportSnapshot> {
    const warn = options.warn ?? (() => {});
    const found = await survey(bundle);
    if (!found?.track) throw new Error("no table of location samples found in the backup");

    const car = pickCar(found, options.vin ?? null);
    if (found.cars.length > 0 && !car) throw new Error(`the backup holds no car with VIN ${options.vin}`);
    const carId = car?.id ?? null;
    const vin = car?.vin ?? options.vin ?? null;
    if (found.track.car !== -1 && carId === null && found.cars.length === 0) {
      warn("the backup names no cars — every sample is imported as one car");
    }
    if (found.track.trip === -1) {
      warn("samples carry no trip — drives are inferred from speed alone, so a long stop may split one");
    }
    if (found.charges && found.charges.car === -1 && !found.charges.sessionTable) {
      warn("charger readings could not be tied to a car — they are all imported with this one");
    }

    const tracks: MergeTrack<unknown>[] = [
      { name: "driving", maxAgeMs: 7 * 86_400_000, rows: withParking(readTrack(bundle, found, carId)) },
    ];
    if (found.charges) {
      tracks.push({ name: "charging", maxAgeMs: 30 * 60_000, rows: withSessions(readCharges(bundle, found, carId)) });
    }
    if (found.versions) {
      tracks.push({ name: "version", maxAgeMs: Infinity, rows: readVersions(bundle, found, carId) });
    }

    const carType = vin ? carTypeFromVin(vin) : null;
    const minIntervalMs = (options.minIntervalS ?? 0) * 1000;
    let lastEmittedAt = -Infinity;
    let lastShift: string | null = null;
    let lastState: string | null = null;
    let emitted = 0;

    for await (const sample of mergeTracks(tracks)) {
      const at = sample.at;
      if (options.until !== undefined && at > options.until) break;
      const drive = sample.tracks.driving as TrackRow | null;
      const charge = sample.tracks.charging as ChargeRow | null;
      const version = sample.tracks.version as string | null;
      // A version row only labels the samples around it; it is not a sample.
      if (sample.ages.driving !== 0 && (sample.ages.charging ?? Infinity) !== 0) continue;

      const shift = drive?.shift ?? null;
      const state = charge?.state ?? null;
      const transition = shift !== lastShift || state !== lastState;
      lastShift = shift;
      lastState = state;
      if (options.since !== undefined && at < options.since) continue;
      if (!transition && minIntervalMs > 0 && at - lastEmittedAt < minIntervalMs) continue;
      lastEmittedAt = at;
      emitted++;

      // A reading from the charger table is fresher than the sample's for the
      // values both carry.
      const charging = charge !== null && state !== "Disconnected";
      yield {
        at,
        data: {
          vin,
          display_name: options.carName ?? car?.name ?? null,
          state: "online",
          drive_state: {
            timestamp: at,
            latitude: drive?.lat ?? null,
            longitude: drive?.lon ?? null,
            speed: drive?.speedMph ?? null,
            power: drive?.powerKw ?? null,
            shift_state: shift,
            heading: null,
          },
          charge_state: {
            timestamp: at,
            charging_state: state,
            battery_level: (charging ? charge.level : null) ?? drive?.level ?? null,
            usable_battery_level: (charging ? charge.usable : null) ?? drive?.usable ?? null,
            battery_range: (charging ? charge.ratedMi : null) ?? drive?.ratedMi ?? null,
            ideal_battery_range: (charging ? charge.idealMi : null) ?? drive?.idealMi ?? null,
            est_battery_range: drive?.estMi ?? null,
            charge_energy_added: charge?.energyKwh ?? null,
            charger_actual_current: charge?.current ?? null,
            charger_phases: charge?.phases ?? null,
            charger_pilot_current: charge?.pilot ?? null,
            charger_power: charge?.power ?? null,
            charger_voltage: charge?.voltage ?? null,
            conn_charge_cable: charge?.cable ?? null,
            fast_charger_present: charge?.fastPresent ?? null,
            fast_charger_brand: charge?.fastBrand ?? null,
            fast_charger_type: charge?.fastType ?? null,
            battery_heater_on: charge?.heaterOn ?? null,
          },
          climate_state: {
            timestamp: at,
            outside_temp: (charging ? charge.outsideC : null) ?? drive?.outsideC ?? null,
            inside_temp: drive?.insideC ?? null,
            is_climate_on: drive?.climateOn ?? null,
          },
          vehicle_state: {
            timestamp: at,
            odometer: drive?.odometerMi ?? null,
            car_version: version,
            tpms_pressure_fl: drive?.tpms[0] ?? null,
            tpms_pressure_fr: drive?.tpms[1] ?? null,
            tpms_pressure_rl: drive?.tpms[2] ?? null,
            tpms_pressure_rr: drive?.tpms[3] ?? null,
          },
          vehicle_config: carType
            ? {
                car_type: carType,
                trim_badging: car?.trim ?? null,
                exterior_color: car?.color ?? null,
                wheel_type: car?.wheels ?? null,
              }
            : null,
        } satisfies VehicleData,
      };
    }
    if (emitted === 0) warn("no samples for this car in the period imported");
  },
};

function tableOf(found: Survey, column: string): string {
  return found.tables.find((table) => table.columns.includes(column))?.table ?? "?";
}

function pickCar(found: Survey, vin: string | null): CarRow | null {
  if (vin) return found.cars.find((car) => car.vin === vin) ?? null;
  return found.cars[0] ?? null;
}

// ---------------------------------------------------------------------------
// Table readers

interface TrackRow {
  trip: string | null;
  shift: string | null;
  lat: number | null;
  lon: number | null;
  speedMph: number | null;
  powerKw: number | null;
  odometerMi: number | null;
  level: number | null;
  usable: number | null;
  ratedMi: number | null;
  idealMi: number | null;
  estMi: number | null;
  outsideC: number | null;
  insideC: number | null;
  climateOn: boolean | null;
  tpms: [number | null, number | null, number | null, number | null];
}

interface ChargeRow {
  session: string | null;
  state: string | null;
  level: number | null;
  usable: number | null;
  energyKwh: number | null;
  current: number | null;
  phases: number | null;
  pilot: number | null;
  power: number | null;
  voltage: number | null;
  cable: string | null;
  fastPresent: boolean | null;
  fastBrand: string | null;
  fastType: string | null;
  ratedMi: number | null;
  idealMi: number | null;
  outsideC: number | null;
  heaterOn: boolean | null;
}

function num(fields: (string | null)[], index: number): number | null {
  if (index === -1) return null;
  const value = fields[index];
  if (value == null || value === "") return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function str(fields: (string | null)[], index: number): string | null {
  return index === -1 ? null : (fields[index] ?? null);
}

function bool(fields: (string | null)[], index: number): boolean | null {
  const value = str(fields, index);
  if (value === "t" || value === "true") return true;
  if (value === "f" || value === "false") return false;
  return null;
}

function miles(fields: (string | null)[], column: Column | null): number | null {
  if (!column) return null;
  const value = num(fields, column.index);
  return value === null || column.miles ? value : value * MILES_PER_KM;
}

function sameCar(owner: string | null, carId: string | null): boolean {
  return carId === null || owner === null || owner === carId;
}

async function* tableRows(bundle: ImportBundle, found: Survey, table: string): AsyncIterable<(string | null)[]> {
  for await (const event of readDump(bundle.lines(found.path), (header) => header.table === table)) {
    if (event.kind === "row") yield event.fields;
    else if (event.kind === "end" && event.header.table === table) return;
  }
}

async function* readTrack(
  bundle: ImportBundle,
  found: Survey,
  carId: string | null,
): AsyncIterable<TimedRow<TrackRow>> {
  const t = found.track!;
  for await (const f of tableRows(bundle, found, t.table)) {
    if (!sameCar(str(f, t.car), carId)) continue;
    const at = parseDumpTimestamp(str(f, t.time));
    if (at === null) continue;
    const speedMph = miles(f, t.speed);
    const trip = str(f, t.trip);
    yield {
      at,
      row: {
        trip,
        shift: t.trip !== -1 ? (trip !== null ? "D" : null) : (speedMph ?? 0) > 0 ? "D" : "P",
        lat: num(f, t.lat),
        lon: num(f, t.lon),
        speedMph,
        powerKw: num(f, t.power),
        odometerMi: miles(f, t.odometer),
        level: num(f, t.level),
        usable: num(f, t.usable),
        ratedMi: miles(f, t.rated),
        idealMi: miles(f, t.ideal),
        estMi: miles(f, t.est),
        outsideC: num(f, t.outside),
        insideC: num(f, t.inside),
        climateOn: bool(f, t.climate),
        tpms: [num(f, t.tpms[0]), num(f, t.tpms[1]), num(f, t.tpms[2]), num(f, t.tpms[3])],
      },
    };
  }
}

/**
 * Puts the car in park a second after a trip's last sample, so the state
 * machine ends the drive where the logger did. A sample outside any trip
 * carries the park on.
 */
async function* withParking(rows: AsyncIterable<TimedRow<TrackRow>>): AsyncIterable<TimedRow<TrackRow>> {
  let previous: TimedRow<TrackRow> | null = null;
  for await (const current of rows) {
    if (previous?.row.shift === "D" && current.row.trip !== previous.row.trip && current.at > previous.at + 1000) {
      yield parked(previous);
    }
    if (current.row.shift === null && previous) current.row.shift = "P";
    yield current;
    previous = current;
  }
  if (previous?.row.shift === "D" && previous.row.trip !== null) yield parked(previous);
}

function parked(last: TimedRow<TrackRow>): TimedRow<TrackRow> {
  return { at: last.at + 1000, row: { ...last.row, trip: null, shift: "P", speedMph: 0, powerKw: 0 } };
}

async function* readCharges(
  bundle: ImportBundle,
  found: Survey,
  carId: string | null,
): AsyncIterable<TimedRow<ChargeRow>> {
  const c = found.charges!;
  const owners = c.sessionTable ? found.owners.get(c.sessionTable) : undefined;
  for await (const f of tableRows(bundle, found, c.table)) {
    const session = str(f, c.session);
    const owner = c.car !== -1 ? str(f, c.car) : session !== null && owners ? (owners.get(session) ?? null) : null;
    if (!sameCar(owner, carId)) continue;
    const at = parseDumpTimestamp(str(f, c.time));
    if (at === null) continue;
    yield {
      at,
      row: {
        session,
        state: null,
        level: num(f, c.level),
        usable: num(f, c.usable),
        energyKwh: num(f, c.energy),
        current: num(f, c.current),
        phases: num(f, c.phases),
        pilot: num(f, c.pilot),
        power: num(f, c.power),
        voltage: num(f, c.voltage),
        cable: str(f, c.cable),
        fastPresent: bool(f, c.fastPresent),
        fastBrand: str(f, c.fastBrand),
        fastType: str(f, c.fastType),
        ratedMi: miles(f, c.rated),
        idealMi: miles(f, c.ideal),
        outsideC: num(f, c.outside),
        heaterOn: bool(f, c.heaterOn),
      },
    };
  }
}

/** A gap this long between readings without a session column ends a session. */
const SESSION_GAP_MS = 15 * 60_000;

/**
 * Gives each reading a charging state and unplugs the car a second after each
 * session's last reading.
 */
async function* withSessions(rows: AsyncIterable<TimedRow<ChargeRow>>): AsyncIterable<TimedRow<ChargeRow>> {
  let previous: TimedRow<ChargeRow> | null = null;
  let delivered = false;
  for await (const current of rows) {
    const newSession =
      previous !== null &&
      (current.row.session !== null
        ? current.row.session !== previous.row.session
        : current.at - previous.at > SESSION_GAP_MS);
    if (newSession && current.at > previous!.at + 1000) yield unplugged(previous!);
    if (previous === null || newSession) delivered = false;
    const flowing = (current.row.power ?? 0) > 0 || (current.row.current ?? 0) > 0;
    if (flowing) delivered = true;
    current.row.state = flowing ? "Charging" : delivered ? "Complete" : "Starting";
    yield current;
    previous = current;
  }
  if (previous) yield unplugged(previous);
}

function unplugged(last: TimedRow<ChargeRow>): TimedRow<ChargeRow> {
  return {
    at: last.at + 1000,
    row: {
      ...last.row,
      state: "Disconnected",
      current: null,
      phases: null,
      pilot: null,
      power: null,
      voltage: null,
      fastPresent: null,
    },
  };
}

async function* readVersions(
  bundle: ImportBundle,
  found: Survey,
  carId: string | null,
): AsyncIterable<TimedRow<string>> {
  const v = found.versions!;
  const rows: TimedRow<string>[] = [];
  for await (const f of tableRows(bundle, found, v.table)) {
    if (!sameCar(str(f, v.car), carId)) continue;
    const at = parseDumpTimestamp(str(f, v.time));
    const version = str(f, v.version);
    if (at !== null && version) rows.push({ at, row: version.split(" ")[0]! });
  }
  // Small table, and dumps keep insertion order — sort to be safe.
  yield* rows.sort((a, b) => a.at - b.at);
}
