import type { ChargingLocationDto, ChargingSideDto, ChargingStatsDto } from "@shared/api-types";
import { zonedWeekdayHour } from "@shared/timeBuckets";
import { DC_SESSION, HAS_ENERGY, PRICED_ENERGY_KWH, SESSION_ENERGY_KWH } from "../charges";
import { carClause } from "../clauses";
import type { SqlDatabase } from "../../../platform/ports";

/** Charging analytics: the AC/DC split, where the energy came from, and the DC curve. */

/** A session's location label, shared by the two orderings of the roll-up. */
const CHARGE_LOCATION_LABEL = "COALESCE(g.name, a.city, a.display_name, 'Unknown')";
const CHARGE_LOCATION_JOINS = `
  LEFT JOIN geofences g ON g.id = cp.geofence_id
  LEFT JOIN addresses a ON a.id = cp.address_id`;

/**
 * True for a session where any sample named Tesla as the charger brand.
 *
 * Not every car reports a brand — some never populate the field at all — so a zero
 * here can mean "no Supercharging" or "the car does not say". The two are told apart
 * by BRAND_REPORTED below, and the share is returned as null in the second case rather
 * than as a confident nought.
 */
const SUPERCHARGER = `EXISTS (SELECT 1 FROM charges WHERE charging_process_id = cp.id AND fast_charger_brand = 'Tesla')`;

interface LocationRow {
  label: string;
  count: number;
  energy: number | null;
  cost_cents: number | null;
  geofence_id: number | null;
  priced_energy: number | null;
}

function toLocation(row: LocationRow): ChargingLocationDto {
  return {
    label: row.label,
    geofenceId: row.geofence_id ?? null,
    count: row.count,
    energyKwh: row.energy ?? null,
    costCents: row.cost_cents ?? null,
    pricedEnergyKwh: row.priced_energy ?? null,
  };
}

/**
 * The charging roll-up: the AC/DC split, where the energy and the money went, the
 * SoC bands sessions start from, when charging happens, and the average DC taper.
 *
 * Cost per 100 km is the reason several of these figures exist — it is the only one
 * that compares against a petrol car — so the distance driven over the same window
 * is read here rather than left to the caller to line up separately.
 */
export async function chargingStats(
  db: SqlDatabase,
  opts: { from: number; to: number; carId?: number; timezone: string },
): Promise<ChargingStatsDto> {
  const car = carClause(opts.carId);
  const params = [opts.from, opts.to, ...car.params];
  const cpWhere = `cp.end_date_at IS NOT NULL AND ${HAS_ENERGY}
    AND cp.start_date_at >= ? AND cp.start_date_at < ?${carClause(opts.carId, "cp").sql}`;

  // Grouped by Supercharger as well as by current type, so the Supercharger share
  // of the spend falls out of the same pass rather than costing another query.
  const splitQuery = db
    .prepare(
      `SELECT CASE WHEN ${DC_SESSION} THEN 'dc' ELSE 'ac' END AS kind,
              CASE WHEN ${SUPERCHARGER} THEN 1 ELSE 0 END AS supercharger,
              COUNT(*) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy, SUM(cp.cost_cents) AS cost_cents,
              SUM(${PRICED_ENERGY_KWH}) AS priced_energy, SUM(cp.duration_min) AS duration_min,
              SUM(cp.cost_cents IS NULL) AS unpriced
       FROM charging_processes cp
       WHERE ${cpWhere}
       GROUP BY kind, supercharger`,
    )
    .bind(...params)
    .all<{
      kind: "ac" | "dc";
      supercharger: number;
      count: number;
      energy: number | null;
      cost_cents: number | null;
      priced_energy: number | null;
      duration_min: number | null;
      unpriced: number;
    }>();

  const locationsQuery = db
    .prepare(
      `SELECT ${CHARGE_LOCATION_LABEL} AS label, MAX(g.id) AS geofence_id,
              COUNT(*) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy, SUM(cp.cost_cents) AS cost_cents,
              SUM(${PRICED_ENERGY_KWH}) AS priced_energy
       FROM charging_processes cp ${CHARGE_LOCATION_JOINS}
       WHERE ${cpWhere}
       GROUP BY label ORDER BY energy DESC LIMIT 10`,
    )
    .bind(...params)
    .all<LocationRow>();

  // Ordered by spend, which is a different ten places: a cheap home charger tops the
  // energy table and a handful of motorway stops top this one.
  const byCostQuery = db
    .prepare(
      `SELECT ${CHARGE_LOCATION_LABEL} AS label, MAX(g.id) AS geofence_id,
              COUNT(*) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy, SUM(cp.cost_cents) AS cost_cents,
              SUM(${PRICED_ENERGY_KWH}) AS priced_energy
       FROM charging_processes cp ${CHARGE_LOCATION_JOINS}
       WHERE ${cpWhere} AND cp.cost_cents IS NOT NULL
       GROUP BY label ORDER BY cost_cents DESC LIMIT 10`,
    )
    .bind(...params)
    .all<LocationRow>();

  // Which 10 % battery bands sessions start from.
  const bandsQuery = db
    .prepare(
      `SELECT (start_battery_level / 10) * 10 AS band, COUNT(*) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy
       FROM charging_processes cp
       WHERE end_date_at IS NOT NULL AND start_battery_level IS NOT NULL
         AND start_date_at >= ? AND start_date_at < ?${car.sql}
       GROUP BY band ORDER BY band`,
    )
    .bind(...params)
    .all<{ band: number; count: number; energy: number | null }>();

  const distanceQuery = db
    .prepare(
      `SELECT SUM(distance) AS distance FROM drives
       WHERE end_date_at IS NOT NULL AND start_date_at >= ? AND start_date_at < ?${car.sql}`,
    )
    .bind(...params)
    .first<{ distance: number | null }>();

  /*
    Session start instants, bucketed into local weekday and hour here rather than in
    SQL. A heatmap cell is not a contiguous range — "every Tuesday at 09:00" is
    fifty-two separate hours — so it cannot be expressed as the bucket bounds the
    rest of this module passes down, and SQLite has no time-zone database to do it
    with. One row per session is a small read: a heavy user charges a few hundred
    times a year, not a few hundred thousand.
  */
  const startsQuery = db
    .prepare(
      `SELECT cp.start_date_at AS at, ${SESSION_ENERGY_KWH} AS energy
       FROM charging_processes cp WHERE ${cpWhere}`,
    )
    .bind(...params)
    .all<{ at: number; energy: number | null }>();

  // Average DC power at each 10 % of the pack. Restricted to samples that were
  // actually delivering, so the idle minutes at either end of a session do not drag
  // the curve down. DC is DC_SESSION's positive evidence: a missing phase count is
  // common on AC too.
  const curveQuery = db
    .prepare(
      `SELECT (ch.battery_level / 10) * 10 AS band, AVG(ch.charger_power) AS avg_power, COUNT(*) AS samples
       FROM charges ch
       JOIN charging_processes cp ON cp.id = ch.charging_process_id
       WHERE ${cpWhere} AND ch.battery_level IS NOT NULL AND ch.charger_power > 0
         AND ${DC_SESSION}
       GROUP BY band ORDER BY band`,
    )
    .bind(...params)
    .all<{ band: number; avg_power: number | null; samples: number }>();

  const brandReportedQuery = db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM charges ch JOIN charging_processes cp ON cp.id = ch.charging_process_id
                      WHERE ${cpWhere} AND ch.fast_charger_brand IS NOT NULL) AS reported`,
    )
    .bind(...params)
    .first<{ reported: number }>();

  // Independent reads: on D1 each is a round trip, so they go out together.
  const [split, locations, byCost, bands, distance, starts, curve, brandReported] = await Promise.all([
    splitQuery,
    locationsQuery,
    byCostQuery,
    bandsQuery,
    distanceQuery,
    startsQuery,
    curveQuery,
    brandReportedQuery,
  ]);

  const sumOf = (
    rows: typeof split.results,
    field: "count" | "energy" | "cost_cents" | "priced_energy" | "duration_min",
  ): number | null => {
    const present = rows.filter((row) => row[field] != null);
    if (present.length === 0) return null;
    return present.reduce((total, row) => total + (row[field] as number), 0);
  };

  const toSide = (kind: "ac" | "dc"): ChargingSideDto => {
    const rows = split.results.filter((row) => row.kind === kind);
    return {
      count: rows.reduce((total, row) => total + row.count, 0),
      energyKwh: sumOf(rows, "energy"),
      costCents: sumOf(rows, "cost_cents"),
      pricedEnergyKwh: sumOf(rows, "priced_energy"),
      durationMin: sumOf(rows, "duration_min"),
    };
  };

  const totalCostCents = sumOf(split.results, "cost_cents");
  // Null, not zero, when the car never names a brand: "none of it" and "cannot say"
  // are different answers and only one of them is ours to give.
  const superchargerCostCents = brandReported?.reported
    ? sumOf(
        split.results.filter((row) => row.supercharger === 1),
        "cost_cents",
      )
    : null;

  const cells = new Map<string, { weekday: number; hour: number; count: number; energyKwh: number | null }>();
  for (const row of starts.results) {
    const { weekday, hour } = zonedWeekdayHour(row.at, opts.timezone);
    const key = `${weekday}-${hour}`;
    const cell = cells.get(key) ?? { weekday, hour, count: 0, energyKwh: null };
    cell.count += 1;
    if (row.energy != null) cell.energyKwh = (cell.energyKwh ?? 0) + row.energy;
    cells.set(key, cell);
  }

  const distanceKm = distance?.distance ?? null;

  return {
    ac: toSide("ac"),
    dc: toSide("dc"),
    topLocations: locations.results.map(toLocation),
    topByCost: byCost.results.map(toLocation),
    startSocBands: bands.results.map((r) => ({ band: r.band, count: r.count, energyKwh: r.energy ?? null })),
    totalCostCents,
    unpricedCount: split.results.reduce((total, row) => total + row.unpriced, 0),
    superchargerCostCents,
    distanceKm,
    costPer100kmCents:
      totalCostCents != null && distanceKm != null && distanceKm > 0 ? (totalCostCents / distanceKm) * 100 : null,
    heatmap: [...cells.values()].sort((a, b) => a.weekday - b.weekday || a.hour - b.hour),
    dcCurve: curve.results.map((r) => ({ band: r.band, avgPowerKw: r.avg_power ?? null, samples: r.samples })),
  };
}
