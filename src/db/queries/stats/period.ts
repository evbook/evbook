import type { PeriodStatsDto, PreferredRange } from "@shared/api-types";
import { consumptionPer100km, METERED_DISTANCE } from "../../../core/derive/consumption";
import { buildBuckets, type FirstDay, type Period } from "@shared/timeBuckets";
import { HAS_ENERGY, PRICED_ENERGY_KWH, SESSION_ENERGY_KWH } from "../charges";
import { rangeColumns } from "../clauses";
import { START_BATTERY } from "../drives";
import { rangeAtFullKm } from "@shared/range";
import type { SqlDatabase } from "../../../platform/ports";

/**
 * A CTE naming every bucket's bounds, so one grouped query can do the work of one
 * query per bucket.
 *
 * The bounds arrive as a JSON array of `[from, to)` pairs and `json_each` turns
 * them back into rows — one bind parameter whatever the bucket count, rather than
 * a `VALUES` list stitched together with string concatenation. `key` is the array
 * index, which is also the bucket's position in the caller's own array.
 */
const BUCKET_CTE = `WITH b(idx, lo, hi) AS (
    SELECT je.key, json_extract(je.value, '$[0]'), json_extract(je.value, '$[1]')
    FROM json_each(?1) AS je
  )`;

/**
 * Per-period rollup. Buckets are computed in the user's time zone (see
 * shared/timeBuckets) and each one is aggregated by its exact UTC bounds.
 *
 * Two queries, not two per bucket: grouping the buckets in SQL rather than looping
 * over them in TypeScript is what keeps `period=day` over a year to a pair of round
 * trips instead of seven hundred and thirty.
 */
export async function periodStats(
  db: SqlDatabase,
  opts: {
    from: number;
    to: number;
    period: Period;
    timezone: string;
    carId?: number;
    preferredRange: PreferredRange;
    /**
     * Which day weeks start on, so grouping by week matches the week the viewer's
     * date range picker selected. Monday when the caller does not say.
     */
    firstDay?: FirstDay;
  },
): Promise<PeriodStatsDto> {
  const buckets = buildBuckets(opts.from, opts.to, opts.period, opts.timezone, undefined, opts.firstDay);
  if (buckets.length === 0) return { period: opts.period, timezone: opts.timezone, buckets: [] };

  const range = rangeColumns(opts.preferredRange, "d");
  const bounds = JSON.stringify(buckets.map((b) => [b.from, b.to]));
  // ?1 is the bounds, so a car filter is ?2.
  const forCar = (table: string) => (opts.carId === undefined ? "" : ` AND ${table}.car_id = ?2`);
  const carParams = opts.carId === undefined ? [] : [opts.carId];

  const [drives, charges] = await Promise.all([
    db
      .prepare(
        `${BUCKET_CTE}
         SELECT b.idx AS idx, COUNT(d.id) AS count, SUM(d.distance) AS distance,
                SUM(d.duration_min) AS duration_min,
                SUM((${range.start} - ${range.end}) * c.efficiency) AS energy_kwh,
                ${METERED_DISTANCE(`(${range.start} - ${range.end}) * c.efficiency`)} AS metered_distance,
                SUM(${START_BATTERY} - ep.battery_level) AS soc_used,
                SUM(CASE WHEN (${START_BATTERY} - ep.battery_level) IS NOT NULL THEN d.distance END) AS soc_distance
         FROM b
         LEFT JOIN drives d
           ON d.start_date_at >= b.lo AND d.start_date_at < b.hi
              AND d.end_date_at IS NOT NULL${forCar("d")}
         LEFT JOIN cars c ON c.id = d.car_id
         LEFT JOIN positions sp ON sp.id = d.start_position_id
         LEFT JOIN positions ep ON ep.id = d.end_position_id
         GROUP BY b.idx`,
      )
      .bind(bounds, ...carParams)
      .all<{
        idx: number;
        count: number;
        distance: number | null;
        duration_min: number | null;
        energy_kwh: number | null;
        metered_distance: number | null;
        soc_used: number | null;
        soc_distance: number | null;
      }>(),
    db
      .prepare(
        `${BUCKET_CTE}
         SELECT b.idx AS idx, COUNT(cp.id) AS count, SUM(${SESSION_ENERGY_KWH}) AS energy,
                SUM(cp.cost_cents) AS cost_cents, SUM(${PRICED_ENERGY_KWH}) AS priced_energy
         FROM b
         LEFT JOIN charging_processes cp
           ON cp.start_date_at >= b.lo AND cp.start_date_at < b.hi
              AND cp.end_date_at IS NOT NULL AND ${HAS_ENERGY}${forCar("cp")}
         GROUP BY b.idx`,
      )
      .bind(bounds, ...carParams)
      .all<{
        idx: number;
        count: number;
        energy: number | null;
        cost_cents: number | null;
        priced_energy: number | null;
      }>(),
  ]);

  const drivesByIdx = new Map(drives.results.map((r) => [r.idx, r]));
  const chargesByIdx = new Map(charges.results.map((r) => [r.idx, r]));

  const rows = buckets.map((bucket, idx) => {
    const driven = drivesByIdx.get(idx);
    const charge = chargesByIdx.get(idx);

    const distanceKm = driven?.distance ?? null;
    const energyKwh = driven?.energy_kwh ?? null;
    // Already the per-session max summed in SQL, so it does not shift when the same
    // sessions are regrouped. Zero means the bucket held no session at all — the
    // LEFT JOIN's phantom row — which is a gap, not a 0 kWh charge.
    const chargedKwh = (charge?.energy ?? 0) || null;
    const costCents = charge?.cost_cents ?? null;
    const pricedKwh = charge?.priced_energy ?? null;

    return {
      key: bucket.key,
      label: bucket.label,
      from: bucket.from,
      driveCount: driven?.count ?? 0,
      distanceKm,
      durationMin: driven?.duration_min ?? null,
      energyUsedKwh: energyKwh,
      consumptionKwhPer100km: consumptionPer100km(energyKwh, driven?.metered_distance ?? null),
      socUsedPoints: driven?.soc_used ?? null,
      socUsedDistanceKm: driven?.soc_distance ?? null,
      rangeAtFullKm: rangeAtFullKm(driven?.soc_distance ?? null, driven?.soc_used ?? null),
      chargeCount: charge?.count ?? 0,
      energyChargedKwh: chargedKwh,
      costCents,
      pricedEnergyKwh: pricedKwh,
      // Ratios are always recomputed from the summed numerator and denominator.
      // Averaging per-bucket ratios would be the average-of-averages bug. Per kWh
      // divides by the priced sessions' energy only: an unpriced one is not free.
      costPerKwhCents: costCents != null && pricedKwh ? costCents / pricedKwh : null,
      costPer100kmCents: costCents != null && distanceKm ? (costCents / distanceKm) * 100 : null,
    };
  });

  return { period: opts.period, timezone: opts.timezone, buckets: rows };
}
