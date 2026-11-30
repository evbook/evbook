import type { DriveStatsDto, EfficiencyStatsDto, OdometerSeriesDto, PreferredRange } from "@shared/api-types";
import { consumptionPer100km, METERED_DISTANCE } from "../../../core/derive/consumption";
import {
  END_LABEL as DRIVE_END_LABEL,
  END_REGION as DRIVE_END_REGION,
  JOINS as DRIVE_JOINS,
  energyExpr,
} from "../drives";
import { carClause } from "../clauses";
import { bucketWidthFor, DAY_MS } from "./buckets";
import type { SqlDatabase } from "../../../platform/ports";

/** Drive analytics: efficiency against temperature, the odometer, and the typical drive. */

/** Width of a temperature band, °C. */
const TEMP_BAND_C = 5;

/**
 * Consumption against outside temperature, plus net versus gross.
 *
 * Net is what the drives took out of the pack, derived the same way the drives list
 * derives it: range delta times the car's measured efficiency. Gross is what the wall
 * delivered over the same window, so charging losses are inside it — which is the
 * honest number for what a kilometre costs, and the one nothing in the app showed.
 */
export async function efficiencyStats(
  db: SqlDatabase,
  opts: { from: number; to: number; carId?: number; preferredRange: PreferredRange },
): Promise<EfficiencyStatsDto> {
  const car = carClause(opts.carId);
  const dCar = carClause(opts.carId, "d");
  const window = `d.end_date_at IS NOT NULL AND d.start_date_at >= ? AND d.start_date_at < ?${dCar.sql}`;
  const params = [opts.from, opts.to, ...car.params];
  const energy = energyExpr(opts.preferredRange);

  const drivenQuery = db
    .prepare(
      `SELECT SUM(d.distance) AS distance, SUM(${energy}) AS energy_kwh,
              ${METERED_DISTANCE(energy)} AS metered_distance
       FROM drives d LEFT JOIN cars c ON c.id = d.car_id
       WHERE ${window}`,
    )
    .bind(...params)
    .first<{ distance: number | null; energy_kwh: number | null; metered_distance: number | null }>();

  const chargedQuery = db
    .prepare(
      // Losses are read only off sessions that report both ends, so a car that
      // reports one of them for some sessions does not skew the ratio either way.
      `SELECT SUM(charge_energy_used) AS used,
              -- A pair needs both ends measured: a session that added 0 (a counter
              -- that never moved) while drawing energy counted every kWh as lost.
              SUM(CASE WHEN charge_energy_used > 0 AND charge_energy_added > 0 THEN charge_energy_added END) AS paired_added,
              SUM(CASE WHEN charge_energy_used > 0 AND charge_energy_added > 0 THEN charge_energy_used END) AS paired_used,
              SUM(CASE WHEN charge_energy_used IS NULL THEN charge_energy_added END) AS unpaired_added
       FROM charging_processes
       WHERE end_date_at IS NOT NULL AND start_date_at >= ? AND start_date_at < ?${car.sql}`,
    )
    .bind(...params)
    .first<{
      used: number | null;
      paired_added: number | null;
      paired_used: number | null;
      unpaired_added: number | null;
    }>();

  /*
    Banded with FLOOR rather than integer division, which truncates towards zero: a
    drive at -3 °C would land in the 0 band and be averaged in with a mild day, which
    is exactly the comparison this panel exists to make.
  */
  const bandsQuery = db
    .prepare(
      `SELECT CAST(FLOOR(d.outside_temp_avg / ${TEMP_BAND_C}.0) AS INTEGER) * ${TEMP_BAND_C} AS band,
              COUNT(*) AS drives, SUM(d.distance) AS distance, SUM(${energy}) AS energy_kwh,
              ${METERED_DISTANCE(energy)} AS metered_distance
       FROM drives d LEFT JOIN cars c ON c.id = d.car_id
       WHERE ${window} AND d.outside_temp_avg IS NOT NULL AND d.distance > 0
       GROUP BY band ORDER BY band`,
    )
    .bind(...params)
    .all<{
      band: number;
      drives: number;
      distance: number | null;
      energy_kwh: number | null;
      metered_distance: number | null;
    }>();
  // Independent reads: on D1 each is a round trip, so they go out together.
  const [driven, charged, bands] = await Promise.all([drivenQuery, chargedQuery, bandsQuery]);

  const distanceKm = driven?.distance ?? null;
  const per100 = (kwh: number | null) => consumptionPer100km(kwh, distanceKm);

  const pairedAdded = charged?.paired_added ?? null;
  const pairedUsed = charged?.paired_used ?? null;
  const ratio = pairedAdded != null && pairedUsed != null && pairedAdded > 0 ? pairedUsed / pairedAdded : null;
  // A session that reported only what reached the pack still drew from the wall:
  // its share is estimated from the loss the paired sessions measured, not left at
  // zero, which would make the wall look cheaper than it is. With nothing paired to
  // estimate it from, the wall total is unknown.
  const unpairedAdded = charged?.unpaired_added ?? 0;
  const wallKwh =
    unpairedAdded > 0 ? (ratio != null ? (charged?.used ?? 0) + unpairedAdded * ratio : null) : (charged?.used ?? null);

  return {
    from: opts.from,
    to: opts.to,
    distanceKm,
    netKwhPer100km: consumptionPer100km(driven?.energy_kwh ?? null, driven?.metered_distance ?? null),
    grossKwhPer100km: per100(wallKwh),
    chargingLossShare: ratio != null && ratio > 0 ? 1 - 1 / ratio : null,
    bands: bands.results.map((row) => ({
      fromCelsius: row.band,
      drives: row.drives,
      distanceKm: row.distance ?? null,
      // Over the drives that have an energy figure, as the overall net is.
      consumptionKwhPer100km: consumptionPer100km(row.energy_kwh, row.metered_distance),
    })),
  };
}

/**
 * The odometer as a downsampled series. One reading per bucket rather than an
 * average: an odometer only goes up, so the highest reading in a bucket *is* the
 * value at the end of it, and averaging would round off the steps a road trip makes.
 */
export async function odometerSeries(
  db: SqlDatabase,
  opts: { carId: number; from: number; to: number; points: number },
): Promise<OdometerSeriesDto> {
  const bucketMs = bucketWidthFor(opts.from, opts.to, opts.points);

  const rows = await db
    .prepare(
      // CAST, as in chargeLevel: a bound divisor arrives as REAL, so relying on
      // integer division silently divides exactly and every sample becomes its own
      // bucket — downsampling that quietly does nothing.
      `SELECT CAST(date_at / ?4 AS INTEGER) AS bucket, MAX(odometer) AS odometer
       FROM positions
       WHERE car_id = ?1 AND date_at >= ?2 AND date_at < ?3 AND odometer IS NOT NULL
       GROUP BY bucket ORDER BY bucket`,
    )
    .bind(opts.carId, opts.from, opts.to, bucketMs)
    .all<{ bucket: number; odometer: number | null }>();

  return {
    from: opts.from,
    to: opts.to,
    bucketMs,
    points: rows.results.map((row) => ({ at: row.bucket * bucketMs, odometerKm: row.odometer ?? null })),
  };
}

/** Width of a speed histogram band, km/h. */
const SPEED_BAND_KMH = 20;

const DAYS_PER_MONTH = 30.44;
const DAYS_PER_YEAR = 365.25;

/**
 * Drive aggregates: the typical drive, how fast the odometer is climbing and where
 * the car keeps going.
 *
 * The extrapolations divide by the span the drives themselves cover, not by the
 * window. Asking for a year when only ten weeks are logged would otherwise report a
 * fifth of the real rate — and this figure exists for lease limits and warranty
 * mileage, where a fifth is not a rounding error.
 */
export async function driveStats(
  db: SqlDatabase,
  opts: { from: number; to: number; carId?: number; preferredRange: PreferredRange },
): Promise<DriveStatsDto> {
  const car = carClause(opts.carId, "d");
  const window = `d.end_date_at IS NOT NULL AND d.start_date_at >= ? AND d.start_date_at < ?${car.sql}`;
  const params = [opts.from, opts.to, ...car.params];

  const totalsQuery = db
    .prepare(
      `SELECT COUNT(*) AS count, SUM(d.distance) AS distance, MAX(d.speed_max) AS max_speed,
              SUM(${energyExpr(opts.preferredRange)}) AS energy_kwh,
              MIN(d.start_date_at) AS first_at, MAX(d.end_date_at) AS last_at
       FROM drives d LEFT JOIN cars c ON c.id = d.car_id
       WHERE ${window}`,
    )
    .bind(...params)
    .first<{
      count: number;
      distance: number | null;
      max_speed: number | null;
      energy_kwh: number | null;
      first_at: number | null;
      last_at: number | null;
    }>();

  // The middle drive by distance. SQLite has no median, and one ordered row at an
  // offset is cheaper than reading every distance back to sort in TypeScript.
  const medianQuery = db
    .prepare(
      `SELECT d.distance AS distance FROM drives d
       WHERE ${window} AND d.distance IS NOT NULL
       ORDER BY d.distance
       LIMIT 1 OFFSET (SELECT COUNT(*) / 2 FROM drives d WHERE ${window} AND d.distance IS NOT NULL)`,
    )
    .bind(...params, ...params)
    .first<{ distance: number | null }>();

  const bandsQuery = db
    .prepare(
      `SELECT (CAST(p.speed AS INTEGER) / ${SPEED_BAND_KMH}) * ${SPEED_BAND_KMH} AS band, COUNT(*) AS count
       FROM positions p
       WHERE p.speed IS NOT NULL AND p.speed > 0 AND p.date_at >= ? AND p.date_at < ?
         ${opts.carId === undefined ? "" : " AND p.car_id = ?"}
       GROUP BY band ORDER BY band`,
    )
    .bind(...params)
    .all<{ band: number; count: number }>();

  // Each destination carries where its latest drive parked, so the page can offer
  // to make an unnamed one a geofence with the pin already on the spot.
  const destinationsQuery = db
    .prepare(
      `WITH ends AS (
         SELECT ${DRIVE_END_LABEL} AS label, ${DRIVE_END_REGION} AS region, d.distance AS distance,
                eg.id AS geofence_id, ep.latitude AS latitude, ep.longitude AS longitude,
                ROW_NUMBER() OVER (
                  PARTITION BY ${DRIVE_END_LABEL}, ${DRIVE_END_REGION} ORDER BY d.end_date_at DESC
                ) AS latest
         FROM drives d ${DRIVE_JOINS}
         LEFT JOIN positions ep ON ep.id = d.end_position_id
         WHERE ${window} AND ${DRIVE_END_LABEL} IS NOT NULL
       )
       SELECT label, region, COUNT(*) AS count, SUM(distance) AS distance, MAX(geofence_id) AS geofence_id,
              MAX(CASE WHEN latest = 1 THEN latitude END) AS latitude,
              MAX(CASE WHEN latest = 1 THEN longitude END) AS longitude
       FROM ends
       GROUP BY label, region ORDER BY count DESC, distance DESC LIMIT 10`,
    )
    .bind(...params)
    .all<{
      label: string;
      region: string | null;
      count: number;
      distance: number | null;
      geofence_id: number | null;
      latitude: number | null;
      longitude: number | null;
    }>();
  // Independent reads: on D1 each is a round trip, so they go out together.
  const [totals, median, bands, destinations] = await Promise.all([
    totalsQuery,
    medianQuery,
    bandsQuery,
    destinationsQuery,
  ]);

  const distanceKm = totals?.distance ?? null;
  const energyKwh = totals?.energy_kwh ?? null;

  // At least a day of span, and at least two distinct days of it, before a rate
  // means anything: one afternoon's driving extrapolates to a nonsense year.
  const span = totals?.first_at != null && totals.last_at != null ? (totals.last_at - totals.first_at) / DAY_MS : null;
  const observedDays = span != null && span >= 1 ? span : null;

  const perDay = (value: number | null) => (value != null && observedDays != null ? value / observedDays : null);
  const distancePerDayKm = perDay(distanceKm);

  return {
    from: opts.from,
    to: opts.to,
    count: totals?.count ?? 0,
    distanceKm,
    medianDistanceKm: median?.distance ?? null,
    maxSpeedKmh: totals?.max_speed ?? null,
    observedDays,
    distancePerDayKm,
    energyPerDayKwh: perDay(energyKwh),
    projectedMonthlyKm: distancePerDayKm == null ? null : distancePerDayKm * DAYS_PER_MONTH,
    projectedAnnualKm: distancePerDayKm == null ? null : distancePerDayKm * DAYS_PER_YEAR,
    speedBands: bands.results.map((row) => ({ fromKmh: row.band, count: row.count })),
    topDestinations: destinations.results.map((row) => ({
      label: row.label,
      region: row.region,
      geofenceId: row.geofence_id ?? null,
      latitude: row.latitude ?? null,
      longitude: row.longitude ?? null,
      count: row.count,
      distanceKm: row.distance ?? null,
    })),
  };
}
