import { SESSION_ENERGY_KWH } from "./charges";
import { containsPattern, LIKE_CONTAINS } from "./like";
import type {
  DriveDetailDto,
  DriveDto,
  DriveListDto,
  DrivesDensityDto,
  DrivesRouteDto,
  PreferredRange,
  SameRouteDrivesDto,
  SameRouteDto,
  SameRouteFigure,
} from "@shared/api-types";
import { encodePolyline, type LatLng } from "@shared/polyline";
import { cameraPasses, camerasBbox, type CameraPoint, type SpeedCamera } from "@shared/cameras";
import camerasCyJson from "@shared/cameras-cy.json";
import {
  consumptionPer100km,
  consumptionSql,
  METERED_DISTANCE,
  MIN_CONSUMPTION_DISTANCE_KM,
} from "../../core/derive/consumption";
import { placeRegion, placeSpot } from "./address";
import { rangeColumns } from "./clauses";
import { compareFigures, placeMatch, positionInBox, type Box, type PeerMetric } from "./peers";
import { uncertainty, uncertaintyColumns, type UncertaintyRow } from "./uncertainty";
import type { SqlDatabase } from "../../platform/ports";

/** Read queries for drives. Distances are km, energies kWh. */

/** All camera datasets merged; add a country's JSON to this list as it lands. */
const CAMERAS: SpeedCamera[] = [...(camerasCyJson as SpeedCamera[])];

type DriveSort = "date" | "distance" | "duration" | "speed" | "consumption" | "energy" | "battery";

export interface DriveFilters {
  carId?: number;
  from?: number;
  to?: number;
  minDistanceKm?: number;
  maxDistanceKm?: number;
  minDurationMin?: number;
  maxDurationMin?: number;
  minConsumption?: number;
  maxConsumption?: number;
  /** Only drives that started inside this geofence. */
  startGeofenceId?: number;
  /** Only drives that ended inside this geofence. */
  endGeofenceId?: number;
  search?: string;
  /** Only drives the car was seen making, or only the ones reconstructed after the fact. */
  recorded?: "live" | "reconstructed";
  /**
   * Only drives whose first (last) position lies in this box — the same-route
   * comparison's stand-in for "started (ended) here" outside a geo-fence. Not
   * offered over HTTP, where the list filters on geo-fences alone.
   */
  startNear?: Box;
  endNear?: Box;
  /** Leave this drive out: the one the others are being compared with. */
  excludeId?: number;
  sort: DriveSort;
  dir: "asc" | "desc";
  limit: number;
  offset: number;
  preferredRange: PreferredRange;
}

interface DriveRow extends UncertaintyRow {
  id: number;
  origin_reconstructed: number;
  car_id: number;
  start_date_at: number;
  end_date_at: number | null;
  distance: number | null;
  duration_min: number | null;
  speed_max: number | null;
  power_max: number | null;
  start_km: number | null;
  end_km: number | null;
  outside_temp_avg: number | null;
  inside_temp_avg: number | null;
  start_range_km: number | null;
  end_range_km: number | null;
  start_battery_level: number | null;
  end_battery_level: number | null;
  efficiency: number | null;
  start_label: string | null;
  end_label: string | null;
  start_region: string | null;
  end_region: string | null;
}

/** Exported for the timeline log, which shows drives beside the other event kinds. */
export const JOINS = `
  LEFT JOIN cars c ON c.id = d.car_id
  LEFT JOIN geofences sg ON sg.id = d.start_geofence_id
  LEFT JOIN geofences eg ON eg.id = d.end_geofence_id
  LEFT JOIN addresses sa ON sa.id = d.start_address_id
  LEFT JOIN addresses ea ON ea.id = d.end_address_id`;

/** The car's last battery reading at or before the drive began: where it was parked. */
const PARKED_BATTERY = `(SELECT pp.battery_level FROM positions pp
   WHERE pp.car_id = d.car_id AND pp.date_at <= d.start_date_at AND pp.battery_level IS NOT NULL
   ORDER BY pp.date_at DESC LIMIT 1)`;
/** The first battery reading the drive itself logged. */
const FIRST_DRIVING_BATTERY = `(SELECT fp.battery_level FROM positions fp
   WHERE fp.drive_id = d.id AND fp.battery_level IS NOT NULL ORDER BY fp.date_at LIMIT 1)`;

/**
 * The state of charge the drive began with.
 *
 * A reconstructed origin is the car's last recorded parked position, carried
 * forward because the poller first saw the car already under way (core/
 * driveOrigin.ts). It has no reading of its own, so the level it began with is
 * the one the car was last read at while parked. The first sample inside the
 * drive is too late: on a car polled as sparsely as a Volvo it can be the end
 * of a short drive: 16 km logged on 1 % when the car went from 44 % to 39 %,
 * which made real-world range read 30 % above the car's own figure.
 *
 * A parked reading below the first driving one means the car was charged
 * where nothing saw it, so that one is stale and the first driving one stands.
 * `max()` with two arguments is SQLite's scalar max, and null if either is.
 */
export const START_BATTERY = `COALESCE(sp.battery_level, CASE WHEN d.origin_reconstructed = 1 THEN
  COALESCE(max(${PARKED_BATTERY}, ${FIRST_DRIVING_BATTERY}), ${FIRST_DRIVING_BATTERY}, ${PARKED_BATTERY}) END)`;

/** Prefer a geofence name, then the address, then nothing. */
export const START_LABEL = `COALESCE(sg.name, ${placeSpot("sa")})`;
export const END_LABEL = `COALESCE(eg.name, ${placeSpot("ea")})`;

/**
 * The town each end sits in, shown dimmed after the label. A geofence carries
 * none: it is what the owner called the place, and "Home" is the whole answer.
 */
export const START_REGION = `CASE WHEN sg.name IS NULL THEN ${placeRegion("sa")} END`;
export const END_REGION = `CASE WHEN eg.name IS NULL THEN ${placeRegion("ea")} END`;

/**
 * What free-text search matches, which is deliberately wider than what is
 * displayed: the whole address, so "Berlin" finds a drive whose label is the road
 * it ended on. Shared with the timeline log so searching means one thing.
 */
export const SEARCH_START = "COALESCE(sg.name, sa.display_name, '')";
export const SEARCH_END = "COALESCE(eg.name, ea.display_name, '')";

/** Energy used, derived from range delta times the car's measured efficiency. */
export function energyExpr(preferred: PreferredRange): string {
  const { start, end } = rangeColumns(preferred, "d");
  return `((${start} - ${end}) * c.efficiency)`;
}

function consumptionExpr(preferred: PreferredRange): string {
  return consumptionSql(energyExpr(preferred), "d.distance");
}

/** Allowlisted sort expressions — never interpolate user input into SQL. */
function orderBy(sort: DriveSort, dir: "asc" | "desc", preferred: PreferredRange): string {
  const direction = dir === "asc" ? "ASC" : "DESC";
  const columns: Record<DriveSort, string> = {
    date: "d.start_date_at",
    distance: "d.distance",
    duration: "d.duration_min",
    speed: "d.speed_max",
    energy: energyExpr(preferred),
    consumption: consumptionExpr(preferred),
    // The derived reading listDrives selects, not a column: drives has none by that name.
    battery: START_BATTERY,
  };
  // Nulls last regardless of direction, then a stable tiebreak on id. `NULLS LAST`
  // rather than a leading `IS NULL` term, which would evaluate a derived sort twice.
  return `${columns[sort]} ${direction} NULLS LAST, d.id ${direction}`;
}

function buildWhere(filters: DriveFilters): { sql: string; params: (string | number)[] } {
  const clauses = ["d.end_date_at IS NOT NULL"];
  const params: (string | number)[] = [];
  const consumption = consumptionExpr(filters.preferredRange);

  const add = (sql: string, value: number | string | undefined) => {
    if (value === undefined) return;
    clauses.push(sql);
    params.push(value);
  };

  add("d.car_id = ?", filters.carId);
  add("d.start_date_at >= ?", filters.from);
  // Half-open, like the bucketed queries in stats/period.ts: the picker resolves a preset
  // to one calendar period, so adjacent windows share a boundary instant. An
  // inclusive end would put a drive that started exactly at midnight in both the
  // month before and the month after, and the months would not sum to the total.
  add("d.start_date_at < ?", filters.to);
  add("d.distance >= ?", filters.minDistanceKm);
  add("d.distance <= ?", filters.maxDistanceKm);
  add("d.duration_min >= ?", filters.minDurationMin);
  add("d.duration_min <= ?", filters.maxDurationMin);
  add(`${consumption} >= ?`, filters.minConsumption);
  add(`${consumption} <= ?`, filters.maxConsumption);
  // The geofence the endpoint was matched to, which is what the picker offers —
  // an address the car happens to have stopped at is not a place the owner named.
  add("d.start_geofence_id = ?", filters.startGeofenceId);
  add("d.end_geofence_id = ?", filters.endGeofenceId);

  if (filters.search) {
    clauses.push(`(${SEARCH_START} ${LIKE_CONTAINS} OR ${SEARCH_END} ${LIKE_CONTAINS})`);
    const like = containsPattern(filters.search);
    params.push(like, like);
  }
  if (filters.recorded === "live") clauses.push("d.reconstructed = 0");
  if (filters.recorded === "reconstructed") clauses.push("d.reconstructed = 1");
  for (const [column, box] of [
    ["d.start_position_id", filters.startNear],
    ["d.end_position_id", filters.endNear],
  ] as const) {
    if (!box) continue;
    const near = positionInBox(column, box);
    clauses.push(near.sql);
    params.push(...near.params);
  }
  add("d.id <> ?", filters.excludeId);
  return { sql: clauses.join(" AND "), params };
}

function toDto(row: DriveRow): DriveDto {
  const rangeUsed =
    row.start_range_km != null && row.end_range_km != null ? row.start_range_km - row.end_range_km : null;
  const energyUsedKwh = rangeUsed != null && row.efficiency != null ? rangeUsed * row.efficiency : null;
  const consumptionKwhPer100km = consumptionPer100km(energyUsedKwh, row.distance);

  return {
    id: row.id,
    carId: row.car_id,
    startAt: row.start_date_at,
    endAt: row.end_date_at,
    distanceKm: row.distance,
    durationMin: row.duration_min,
    speedMaxKmh: row.speed_max,
    powerMaxKw: row.power_max,
    startKm: row.start_km,
    endKm: row.end_km,
    outsideTempAvg: row.outside_temp_avg,
    insideTempAvg: row.inside_temp_avg,
    startRangeKm: row.start_range_km,
    endRangeKm: row.end_range_km,
    startBatteryLevel: row.start_battery_level,
    endBatteryLevel: row.end_battery_level,
    energyUsedKwh,
    consumptionKwhPer100km,
    startLabel: row.start_label,
    endLabel: row.end_label,
    startRegion: row.start_region,
    endRegion: row.end_region,
    ...uncertainty(row),
    originReconstructed: row.origin_reconstructed === 1,
  };
}

/** One page of the drives the filters pick, as the list shows them. */
async function selectDrives(db: SqlDatabase, filters: DriveFilters): Promise<DriveDto[]> {
  const { start, end } = rangeColumns(filters.preferredRange, "d");
  const where = buildWhere(filters);
  const rows = await db
    .prepare(
      `SELECT d.id, d.car_id, d.start_date_at, d.end_date_at, d.distance, d.duration_min,
              d.speed_max, d.power_max, d.start_km, d.end_km, d.outside_temp_avg, d.inside_temp_avg,
              ${start} AS start_range_km, ${end} AS end_range_km,
              ${START_BATTERY} AS start_battery_level, ep.battery_level AS end_battery_level,
              ${uncertaintyColumns("d")}, d.origin_reconstructed,
              c.efficiency AS efficiency,
              ${START_LABEL} AS start_label, ${END_LABEL} AS end_label,
              ${START_REGION} AS start_region, ${END_REGION} AS end_region
       FROM drives d ${JOINS}
       LEFT JOIN positions sp ON sp.id = d.start_position_id
       LEFT JOIN positions ep ON ep.id = d.end_position_id
       WHERE ${where.sql}
       ORDER BY ${orderBy(filters.sort, filters.dir, filters.preferredRange)}
       LIMIT ? OFFSET ?`,
    )
    .bind(...where.params, filters.limit, filters.offset)
    .all<DriveRow>();
  return rows.results.map(toDto);
}

export interface CameraCounts {
  passed: number;
  exceeded: number;
}

/**
 * Camera pass counts per drive, from batched reads of the drives' positions
 * inside the camera dataset's region (plus a degree of margin for segment
 * endpoints), chunked so a long window reads in bounded batches. Drives
 * with no positions in the region are absent from the map: no dataset
 * covers them, which callers surface by omitting the counts entirely.
 */
export async function cameraCountsByDrive(db: SqlDatabase, ids: readonly number[]): Promise<Map<number, CameraCounts>> {
  const counts = new Map<number, CameraCounts>();
  const bbox = camerasBbox(CAMERAS);
  if (bbox === null || ids.length === 0) return counts;

  for (let start = 0; start < ids.length; start += 50) {
    const chunk = ids.slice(start, start + 50);
    const tracks = await db
      .prepare(
        `SELECT drive_id, date_at, latitude, longitude, speed, odometer FROM positions
         WHERE drive_id IN (${chunk.map(() => "?").join(",")})
           AND latitude BETWEEN ? AND ? AND longitude BETWEEN ? AND ?
         ORDER BY drive_id, date_at`,
      )
      .bind(...chunk, bbox.minLat - 1, bbox.maxLat + 1, bbox.minLon - 1, bbox.maxLon + 1)
      .all<{
        drive_id: number;
        date_at: number;
        latitude: number;
        longitude: number;
        speed: number | null;
        odometer: number | null;
      }>();
    const byDrive = new Map<number, CameraPoint[]>();
    for (const p of tracks.results) {
      const list = byDrive.get(p.drive_id) ?? [];
      list.push({
        at: p.date_at,
        latitude: p.latitude,
        longitude: p.longitude,
        speedKmh: p.speed,
        odometerKm: p.odometer,
      });
      byDrive.set(p.drive_id, list);
    }
    for (const [driveId, points] of byDrive) {
      const passes = cameraPasses(points, CAMERAS);
      counts.set(driveId, {
        passed: passes.length,
        exceeded: passes.filter((p) => p.exceeded).length,
      });
    }
  }
  return counts;
}

export async function listDrives(db: SqlDatabase, filters: DriveFilters): Promise<DriveListDto> {
  const where = buildWhere(filters);
  const drives = await selectDrives(db, filters);

  const counts = await cameraCountsByDrive(
    db,
    drives.map((d) => d.id),
  );
  for (const drive of drives) {
    const c = counts.get(drive.id);
    if (c) {
      drive.cameraPassCount = c.passed;
      drive.cameraExceededCount = c.exceeded;
    }
  }

  const totals = await db
    .prepare(
      `SELECT COUNT(*) AS count, SUM(d.distance) AS distance, SUM(d.duration_min) AS duration_min,
              SUM(${energyExpr(filters.preferredRange)}) AS energy_kwh,
              ${METERED_DISTANCE(energyExpr(filters.preferredRange))} AS metered_distance
       FROM drives d ${JOINS}
       WHERE ${where.sql}`,
    )
    .bind(...where.params)
    .first<{
      count: number;
      distance: number | null;
      duration_min: number | null;
      energy_kwh: number | null;
      metered_distance: number | null;
    }>();

  // Bounds drive the range sliders, and are computed over everything logged for
  // the selected car rather than the current filter, so the handles stay put
  // while the user drags them.
  const boundsWhere = filters.carId === undefined ? "" : " AND d.car_id = ?";
  const boundsParams = filters.carId === undefined ? [] : [filters.carId];
  const bounds = await db
    .prepare(
      `SELECT MIN(d.distance) AS min_distance, MAX(d.distance) AS max_distance,
              MIN(d.duration_min) AS min_duration, MAX(d.duration_min) AS max_duration,
              MIN(${consumptionExpr(filters.preferredRange)}) AS min_consumption,
              MAX(${consumptionExpr(filters.preferredRange)}) AS max_consumption
       FROM drives d LEFT JOIN cars c ON c.id = d.car_id
       WHERE d.end_date_at IS NOT NULL${boundsWhere}`,
    )
    .bind(...boundsParams)
    .first<{
      min_distance: number | null;
      max_distance: number | null;
      min_duration: number | null;
      max_duration: number | null;
      min_consumption: number | null;
      max_consumption: number | null;
    }>();

  const distanceKm = totals?.distance ?? null;
  const energyKwh = totals?.energy_kwh ?? null;

  return {
    drives,
    totals: {
      count: totals?.count ?? 0,
      distanceKm,
      durationMin: totals?.duration_min ?? null,
      energyKwh,
      consumptionKwhPer100km: consumptionPer100km(energyKwh, totals?.metered_distance ?? null),
    },
    bounds: {
      distanceKm: { min: bounds?.min_distance ?? 0, max: bounds?.max_distance ?? 0 },
      durationMin: { min: bounds?.min_duration ?? 0, max: bounds?.max_duration ?? 0 },
      consumption: { min: bounds?.min_consumption ?? 0, max: bounds?.max_consumption ?? 0 },
    },
  };
}

/**
 * Combined route across the filtered drives, plus what charging happened in the
 * same window. This is what replaced the separate trip-report page.
 */
export async function drivesRoute(db: SqlDatabase, filters: DriveFilters): Promise<DrivesRouteDto> {
  const where = buildWhere(filters);

  const span = await db
    .prepare(
      `SELECT MIN(d.start_date_at) AS from_at, MAX(COALESCE(d.end_date_at, d.start_date_at)) AS to_at
       FROM drives d ${JOINS} WHERE ${where.sql}`,
    )
    .bind(...where.params)
    .first<{ from_at: number | null; to_at: number | null }>();

  // Thin the track so a long window still renders quickly — in SQL, not after
  // the fact. A year of drives is two hundred thousand positions, and reading
  // them all into the Worker to keep one in every hundred and forty costs far
  // more than the count that decides the stride. Sampling on `id` rather than
  // on row order keeps it to one pass: ids are handed out in time order, so
  // every Nth id is an even sample of the track.
  const positionsIn = `p.drive_id IN (SELECT d.id FROM drives d ${JOINS} WHERE ${where.sql})
         AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL`;

  const counted = await db
    .prepare(`SELECT COUNT(*) AS n FROM positions p WHERE ${positionsIn}`)
    .bind(...where.params)
    .first<{ n: number }>();
  const stride = Math.max(1, Math.ceil((counted?.n ?? 0) / 1500));

  // Elevation comes off the thinned sample, not off every position: it costs
  // nothing here, and the highest point of a journey is not going to hide between
  // two samples a few seconds apart.
  const points = await db
    .prepare(
      // Every drive keeps its two ends whatever the stride: thinning by id alone
      // could drop where a drive began or stopped, and the map then joined the
      // wrong points.
      `SELECT p.latitude, p.longitude, p.elevation, p.speed FROM positions p
       WHERE ${positionsIn} AND (p.id % ? = 0
         OR p.id IN (SELECT start_position_id FROM drives WHERE id = p.drive_id)
         OR p.id IN (SELECT end_position_id FROM drives WHERE id = p.drive_id))
       ORDER BY p.date_at`,
    )
    .bind(...where.params, stride)
    .all<{ latitude: number; longitude: number; elevation: number | null; speed: number | null }>();
  // Speed rides along so a trip's map can be coloured by it, as a drive's is.
  const path = points.results.map((p) => ({ latitude: p.latitude, longitude: p.longitude, speedKmh: p.speed }));
  const elevations = points.results.map((p) => p.elevation).filter((value): value is number => value != null);

  let charging = {
    count: 0,
    energyKwh: null as number | null,
    durationMin: null as number | null,
    costCents: null as number | null,
  };
  if (span?.from_at != null && span.to_at != null) {
    const carClause = filters.carId === undefined ? "" : " AND cp.car_id = ?";
    const carParams = filters.carId === undefined ? [] : [filters.carId];
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy, SUM(cp.duration_min) AS duration_min,
                SUM(cp.cost_cents) AS cost_cents
         FROM charging_processes cp
         WHERE cp.end_date_at IS NOT NULL AND cp.start_date_at >= ? AND cp.start_date_at <= ?${carClause}`,
      )
      .bind(span.from_at, span.to_at, ...carParams)
      .first<{ count: number; energy: number | null; duration_min: number | null; cost_cents: number | null }>();
    charging = {
      count: row?.count ?? 0,
      energyKwh: row?.energy ?? null,
      durationMin: row?.duration_min ?? null,
      costCents: row?.cost_cents ?? null,
    };
  }

  return {
    fromAt: span?.from_at ?? null,
    toAt: span?.to_at ?? null,
    path,
    charging,
    minElevationM: elevations.length > 0 ? Math.min(...elevations) : null,
    maxElevationM: elevations.length > 0 ? Math.max(...elevations) : null,
  };
}

/**
 * How many positions a density map is sent, across every drive in the selection.
 * A car logs one every few seconds while it moves, so a year is half a million;
 * this is what draws as roads at the zoom a year of driving fits on, and encodes
 * to a couple of hundred kilobytes.
 */
const DENSITY_POINTS = 40_000;

/**
 * Every filtered drive's own track, for the density map on the drives page. The
 * combined route above joins the drives end to end into one line; here they stay
 * apart, because the map's whole point is how many of them share a road.
 */
export async function drivesDensity(db: SqlDatabase, filters: DriveFilters): Promise<DrivesDensityDto> {
  const where = buildWhere(filters);
  // Named once, so the filter's parameters are bound once however often the
  // selection is consulted below.
  const selection = `WITH sel AS (
         SELECT d.id, d.start_position_id, d.end_position_id FROM drives d ${JOINS} WHERE ${where.sql})`;
  const located = "p.drive_id IN (SELECT id FROM sel) AND p.latitude IS NOT NULL AND p.longitude IS NOT NULL";

  const counted = await db
    .prepare(`${selection} SELECT COUNT(*) AS n FROM positions p WHERE ${located}`)
    .bind(...where.params)
    .first<{ n: number }>();
  const stride = Math.max(1, Math.ceil((counted?.n ?? 0) / DENSITY_POINTS));

  // Thinned in SQL on `id`, as the combined route is. Each drive keeps its two
  // ends whatever the stride: a track that begins somewhere down the road draws
  // a car that never left home, and a drive of two positions would vanish.
  const kept =
    stride === 1
      ? ""
      : ` AND (p.id % ? = 0
              OR p.id IN (SELECT start_position_id FROM sel)
              OR p.id IN (SELECT end_position_id FROM sel))`;
  const rows = await db
    .prepare(
      `${selection}
       SELECT p.drive_id, p.latitude, p.longitude FROM positions p
       WHERE ${located}${kept}
       ORDER BY p.drive_id, p.date_at`,
    )
    .bind(...where.params, ...(stride === 1 ? [] : [stride]))
    .all<{ drive_id: number; latitude: number; longitude: number }>();

  const tracks: string[] = [];
  let driveId: number | null = null;
  let points: LatLng[] = [];
  const close = () => {
    // One position is a place, not somewhere the car drove.
    if (points.length >= 2) tracks.push(encodePolyline(points));
  };
  for (const row of rows.results) {
    if (row.drive_id !== driveId) {
      close();
      driveId = row.drive_id;
      points = [];
    }
    points.push([row.latitude, row.longitude]);
  }
  close();

  return { tracks };
}

export async function getDrive(
  db: SqlDatabase,
  id: number,
  preferredRange: PreferredRange,
  maxPoints = 500,
): Promise<DriveDetailDto | null> {
  const { start, end } = rangeColumns(preferredRange, "d");

  const row = await db
    .prepare(
      `SELECT d.id, d.car_id, d.start_date_at, d.end_date_at, d.distance, d.duration_min,
              d.speed_max, d.power_max, d.start_km, d.end_km, d.outside_temp_avg, d.inside_temp_avg,
              ${start} AS start_range_km, ${end} AS end_range_km,
              ${START_BATTERY} AS start_battery_level, ep.battery_level AS end_battery_level,
              ${uncertaintyColumns("d")}, d.origin_reconstructed,
              sp.latitude AS start_latitude, sp.longitude AS start_longitude,
              ep.latitude AS end_latitude, ep.longitude AS end_longitude,
              d.start_geofence_id, d.end_geofence_id,
              c.efficiency AS efficiency,
              ${START_LABEL} AS start_label, ${END_LABEL} AS end_label,
              ${START_REGION} AS start_region, ${END_REGION} AS end_region
       FROM drives d ${JOINS}
       LEFT JOIN positions sp ON sp.id = d.start_position_id
       LEFT JOIN positions ep ON ep.id = d.end_position_id
       WHERE d.id = ?`,
    )
    .bind(id)
    .first<
      DriveRow & {
        start_latitude: number | null;
        start_longitude: number | null;
        end_latitude: number | null;
        end_longitude: number | null;
        start_geofence_id: number | null;
        end_geofence_id: number | null;
      }
    >();
  if (!row) return null;

  const total = await db
    .prepare("SELECT COUNT(*) AS count FROM positions WHERE drive_id = ?")
    .bind(id)
    .first<{ count: number }>();

  // Downsample by taking every Nth row so long drives stay cheap to chart.
  const stride = Math.max(1, Math.ceil((total?.count ?? 0) / maxPoints));
  const points = await db
    .prepare(
      `SELECT date_at, latitude, longitude, speed, power, battery_level, usable_battery_level,
              odometer, outside_temp, inside_temp, elevation,
              ideal_battery_range_km, rated_battery_range_km
       FROM (
         SELECT *, ROW_NUMBER() OVER (ORDER BY date_at) AS rn FROM positions WHERE drive_id = ?
       )
       WHERE (rn - 1) % ? = 0 OR rn = ?
       ORDER BY date_at`,
    )
    .bind(id, stride, total?.count ?? 1)
    .all<{
      date_at: number;
      latitude: number | null;
      longitude: number | null;
      speed: number | null;
      power: number | null;
      battery_level: number | null;
      usable_battery_level: number | null;
      odometer: number | null;
      outside_temp: number | null;
      inside_temp: number | null;
      elevation: number | null;
      ideal_battery_range_km: number | null;
      rated_battery_range_km: number | null;
    }>();

  // Full-resolution track for camera passes: the downsampled chart points
  // above are too sparse to interpolate speed at a camera.
  const track = await db
    .prepare(
      `SELECT date_at, latitude, longitude, speed, odometer FROM positions
       WHERE drive_id = ? AND latitude IS NOT NULL AND longitude IS NOT NULL
       ORDER BY date_at`,
    )
    .bind(id)
    .all<{
      date_at: number;
      latitude: number;
      longitude: number;
      speed: number | null;
      odometer: number | null;
    }>();

  return {
    ...toDto(row),
    cameraPasses: cameraPasses(
      track.results.map((p) => ({
        at: p.date_at,
        latitude: p.latitude,
        longitude: p.longitude,
        speedKmh: p.speed,
        odometerKm: p.odometer,
      })),
      CAMERAS,
    ),
    startLatitude: row.start_latitude,
    startLongitude: row.start_longitude,
    endLatitude: row.end_latitude,
    endLongitude: row.end_longitude,
    startGeofenceId: row.start_geofence_id,
    endGeofenceId: row.end_geofence_id,
    positionCount: total?.count ?? 0,
    positions: points.results.map((p) => ({
      at: p.date_at,
      latitude: p.latitude,
      longitude: p.longitude,
      speedKmh: p.speed,
      powerKw: p.power,
      batteryLevel: p.battery_level,
      usableBatteryLevel: p.usable_battery_level,
      odometerKm: p.odometer,
      outsideTemp: p.outside_temp,
      insideTemp: p.inside_temp,
      elevation: p.elevation,
      rangeKm: preferredRange === "ideal" ? p.ideal_battery_range_km : p.rated_battery_range_km,
    })),
  };
}

/** Ordered positions for a GPX export. */
export async function getDriveTrack(
  db: SqlDatabase,
  id: number,
): Promise<{ startAt: number; points: { at: number; lat: number; lon: number; elevation: number | null }[] } | null> {
  const drive = await db
    .prepare("SELECT start_date_at FROM drives WHERE id = ?")
    .bind(id)
    .first<{ start_date_at: number }>();
  if (!drive) return null;

  const rows = await db
    .prepare(
      "SELECT date_at, latitude, longitude, elevation FROM positions " +
        "WHERE drive_id = ? AND latitude IS NOT NULL AND longitude IS NOT NULL ORDER BY date_at",
    )
    .bind(id)
    .all<{ date_at: number; latitude: number; longitude: number; elevation: number | null }>();

  return {
    startAt: drive.start_date_at,
    points: rows.results.map((r) => ({ at: r.date_at, lat: r.latitude, lon: r.longitude, elevation: r.elevation })),
  };
}

/**
 * The filters that pick the car's drives along the same route as this one, in
 * the same direction, plus how each end was matched. Null when there is no
 * such drive; `match: null` when an end has nothing to match by.
 */
async function sameRouteQuery(
  db: SqlDatabase,
  id: number,
  preferredRange: PreferredRange,
): Promise<{ filters: DriveFilters; match: NonNullable<SameRouteDto["match"]> } | { match: null } | null> {
  const row = await db
    .prepare(
      `SELECT d.car_id, d.start_geofence_id, d.end_geofence_id,
              sp.latitude AS start_lat, sp.longitude AS start_lon, ep.latitude AS end_lat, ep.longitude AS end_lon
       FROM drives d
       LEFT JOIN positions sp ON sp.id = d.start_position_id
       LEFT JOIN positions ep ON ep.id = d.end_position_id
       WHERE d.id = ?`,
    )
    .bind(id)
    .first<{
      car_id: number;
      start_geofence_id: number | null;
      end_geofence_id: number | null;
      start_lat: number | null;
      start_lon: number | null;
      end_lat: number | null;
      end_lon: number | null;
    }>();
  if (!row) return null;
  const start = placeMatch(row.start_geofence_id, row.start_lat, row.start_lon);
  const end = placeMatch(row.end_geofence_id, row.end_lat, row.end_lon);
  if (!start || !end) return { match: null };
  return {
    match: { start: start.match, end: end.match },
    filters: {
      carId: row.car_id,
      startGeofenceId: start.geofenceId,
      endGeofenceId: end.geofenceId,
      startNear: start.box,
      endNear: end.box,
      // A drive nobody saw has a distance and little else: it would only thin
      // every average out with a figure it does not have.
      recorded: "live",
      sort: "date",
      dir: "desc",
      limit: 50,
      offset: 0,
      preferredRange,
    },
  };
}

/** What a drive is held up against the others by: its figures, each defined once for both. */
function sameRouteMetrics(preferred: PreferredRange): PeerMetric<SameRouteFigure>[] {
  const energy = energyExpr(preferred);
  const metered = METERED_DISTANCE(energy);
  const timed = "d.duration_min > 0 AND d.distance IS NOT NULL";
  return [
    { key: "distanceKm", row: "d.distance" },
    { key: "durationMin", row: "d.duration_min" },
    {
      key: "consumptionKwhPer100km",
      row: consumptionExpr(preferred),
      // As the list's totals have it: all the energy over the distance it was measured across.
      average: `CASE WHEN ${metered} >= ${MIN_CONSUMPTION_DISTANCE_KM} THEN SUM(${energy}) / ${metered} * 100 END`,
    },
    { key: "energyUsedKwh", row: energy },
    {
      key: "avgSpeedKmh",
      row: `CASE WHEN ${timed} THEN d.distance * 60.0 / d.duration_min END`,
      average: `SUM(CASE WHEN ${timed} THEN d.distance END) * 60.0 / SUM(CASE WHEN ${timed} THEN d.duration_min END)`,
    },
    { key: "outsideTempAvg", row: "d.outside_temp_avg" },
  ];
}

/**
 * This drive against the car's other drives from the same start to the same
 * destination. Null when the drive does not exist.
 */
export async function sameRoute(
  db: SqlDatabase,
  id: number,
  preferredRange: PreferredRange,
): Promise<SameRouteDto | null> {
  const query = await sameRouteQuery(db, id, preferredRange);
  if (!query || !query.match) return query;
  const summary = await compareFigures(db, {
    from: `drives d ${JOINS}`,
    idColumn: "d.id",
    dateColumn: "d.start_date_at",
    id,
    where: buildWhere({ ...query.filters, excludeId: id }),
    metrics: sameRouteMetrics(preferredRange),
  });
  return { match: query.match, ...summary };
}

/**
 * The drives along the same route themselves, this one among them, newest
 * first — for comparing by eye. Null when the drive does not exist; an empty
 * list when the route cannot be matched.
 */
export async function sameRouteDrives(
  db: SqlDatabase,
  id: number,
  preferredRange: PreferredRange,
  limit: number,
): Promise<SameRouteDrivesDto | null> {
  const query = await sameRouteQuery(db, id, preferredRange);
  if (!query) return null;
  if (!query.match) return { drives: [], total: 0, limit };
  const filters = { ...query.filters, limit };
  const where = buildWhere(filters);
  const [drives, counted] = await Promise.all([
    selectDrives(db, filters),
    db
      .prepare(`SELECT COUNT(*) AS n FROM drives d ${JOINS} WHERE ${where.sql}`)
      .bind(...where.params)
      .first<{ n: number }>(),
  ]);
  return { drives, total: counted?.n ?? 0, limit };
}
