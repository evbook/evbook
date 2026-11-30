import type { BatteryHealthDto, ChargeLevelDto, PreferredRange, VampireDrainDto } from "@shared/api-types";
import { decodeVin } from "@shared/vin";
import { rangeColumns } from "../clauses";
import { bucketWidthFor, DAY_MS } from "./buckets";
import type { SqlDatabase } from "../../../platform/ports";

/** The battery: its health over time, idle drain, and state of charge. */

/** How far a health window reaches: recent enough to be current, long enough to span a season's swing. */
const HEALTH_WINDOW_MS = 90 * DAY_MS;
/** Sessions a window must hold before it beats simply taking the nearest few. */
const HEALTH_WINDOW_MIN = 4;
/** Nearest sessions to fall back on when the window is thinner than that. */
const HEALTH_FALLBACK_SESSIONS = 8;
/**
 * Smallest SoC span a tick-measured session may cover, percentage points.
 *
 * Every session carries some energy that never reached the cells, and dividing
 * by the span turns a fixed error into one that scales as `1/span`: the same
 * third of a kilowatt-hour is 1 kWh of capacity across 35 points and 5 kWh
 * across 7. Short sessions are not noisy, they are biased, and no amount of
 * them averages out — so a session has to fill a tenth of the pack to count,
 * which is where the endpoint path has always been.
 */
const MIN_TICK_SPAN = 10;
/** Smallest span when only the whole-percent session endpoints exist. */
const MIN_ENDPOINT_SPAN = 10;

/** Sessions worth measuring at all — completed, real energy, and a span the method can work with. */
const HEALTH_ELIGIBLE = `car_id = ?1 AND end_date_at IS NOT NULL AND charge_energy_added > 1
   AND start_battery_level IS NOT NULL AND end_battery_level IS NOT NULL
   AND end_battery_level - start_battery_level >= 5`;

/** A session's capacity measurement: the SoC span it covered and the energy that span took. */
type HealthPoint = {
  at: number;
  odometerKm: number | null;
  capacityKwh: number;
  rangeAt100Km: number | null;
  spanPct: number;
  energyKwh: number;
};

/**
 * One capacity figure for a set of sessions. With enough sessions and enough
 * variety in how much they filled, a least-squares slope of energy against
 * span: the intercept soaks up per-session overhead that a plain ratio would
 * book as capacity. Too few, or spans too alike for the intercept to be
 * identifiable, and it falls back to the median — which unlike a mean shrugs
 * off the odd interrupted session.
 */
function fitCapacityKwh(points: HealthPoint[]): number | null {
  if (points.length === 0) return null;
  const spans = points.map((p) => p.spanPct);
  const spread = Math.max(...spans) - Math.min(...spans);
  if (points.length >= HEALTH_WINDOW_MIN && spread >= 10) {
    const meanSpan = spans.reduce((a, b) => a + b, 0) / points.length;
    const meanEnergy = points.reduce((a, p) => a + p.energyKwh, 0) / points.length;
    let sxx = 0;
    let sxy = 0;
    for (const p of points) {
      const dx = p.spanPct - meanSpan;
      sxx += dx * dx;
      sxy += dx * (p.energyKwh - meanEnergy);
    }
    const fitted = (sxy / sxx) * 100;
    if (fitted > 10 && fitted < 250) return fitted;
  }
  const sorted = points.map((p) => p.capacityKwh).sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Battery health. Usable capacity is derived per qualifying session as
 * energy added divided by the share of the pack it filled.
 *
 * The share is the treacherous half: session levels are whole percents, so on
 * a ten-point session the rounding alone is a ±10 % error. Where per-sample
 * charge rows exist the span is measured between level *ticks* — the first
 * sample at each percent — pinning both ends to a real transition and cutting
 * the error to the sampling interval. The first observed level is no tick
 * (the session merely started somewhere inside it), so measuring starts one
 * level up.
 *
 * The last percent is dropped for the opposite reason: it is not a percent. A
 * session that reaches its charge limit keeps drawing at full power while the
 * displayed level sits still, then jumps to the target and stops — so the final
 * percent absorbs half again what a percent costs, every time, and the span it
 * pretends to be is short by that much. Measuring to the second-to-last tick
 * ends the span on a transition the car actually made. Sessions the pack spent
 * being heated, or that began with usable capacity capped below the displayed
 * level, measure the weather rather than the pack and are dropped.
 *
 * Sessions without samples — imported history, mostly — have no ticks to trim
 * and fall back to the rounded endpoints, padded final percent included. They
 * read a little high, which is worth knowing if a car's log begins with an
 * import and ends with live polling: the baseline is the flattered end.
 *
 * The headline figures then come from a window at each end of the record, not
 * the last few sessions: capacity genuinely reads lower in winter, and a
 * five-session mean measures the season more than the pack.
 *
 * Each session also carries the odometer the car was on, read as the last
 * position before it rather than the highest one. The two agree — an odometer
 * only goes up — but `MAX(odometer)` has to visit every position ever logged
 * for the car, once per session, which on a car with a couple of hundred
 * thousand positions is tens of millions of row reads and several seconds. The
 * ordered lookup walks the (car_id, date_at) index backwards and stops at the
 * first row.
 */
export async function batteryHealth(
  db: SqlDatabase,
  opts: { carId: number; preferredRange: PreferredRange },
): Promise<BatteryHealthDto> {
  const range = rangeColumns(opts.preferredRange, "cp");

  const rows = await db
    .prepare(
      `SELECT cp.id AS id, cp.start_date_at AS at, cp.charge_energy_added AS energy,
              cp.start_battery_level AS start_soc, cp.end_battery_level AS end_soc,
              ${range.start} AS start_range, ${range.end} AS end_range,
              (SELECT p.odometer FROM positions p
                WHERE p.car_id = cp.car_id AND p.date_at <= cp.start_date_at AND p.odometer IS NOT NULL
                ORDER BY p.date_at DESC LIMIT 1) AS odometer
       FROM charging_processes cp
       WHERE ${HEALTH_ELIGIBLE}
       ORDER BY cp.start_date_at`,
    )
    .bind(opts.carId)
    .all<{
      id: number;
      at: number;
      energy: number;
      start_soc: number;
      end_soc: number;
      start_range: number | null;
      end_range: number | null;
      odometer: number | null;
    }>();

  // One row per session that has samples: the first tick, the last tick worth
  // trusting, the level the session opened on, and whether the heater ever ran.
  // `MIN(date_at)` is the lone aggregate in the tick CTE, so SQLite's bare
  // columns read from that earliest row — the moment the pack first showed each
  // level. The heater is read from every sample, not those bare first rows: one
  // that came on part-way through a percent would otherwise go unseen.
  const ticks = await db
    .prepare(
      `WITH tick AS (
         SELECT charging_process_id AS pid, battery_level AS level, MIN(date_at) AS at,
                charge_energy_added AS energy, usable_battery_level AS usable
         FROM charges
         WHERE charging_process_id IN (SELECT id FROM charging_processes WHERE ${HEALTH_ELIGIBLE})
           AND battery_level IS NOT NULL
         GROUP BY charging_process_id, battery_level
       ),
       heat AS (
         SELECT charging_process_id AS pid,
                MAX(MAX(COALESCE(battery_heater_on, 0), COALESCE(battery_heater, 0))) AS heated
         FROM charges
         WHERE charging_process_id IN (SELECT id FROM charging_processes WHERE ${HEALTH_ELIGIBLE})
         GROUP BY charging_process_id
       ),
       marked AS (
         SELECT tick.*,
                ROW_NUMBER() OVER (PARTITION BY pid ORDER BY level) AS rn,
                COUNT(*) OVER (PARTITION BY pid) AS n
         FROM tick
       )
       SELECT lo.pid AS pid, head.level AS start_level, head.usable AS start_usable,
              lo.level AS from_level, lo.energy AS from_energy,
              hi.level AS to_level, hi.energy AS to_energy, COALESCE(heat.heated, 0) AS heated
       FROM marked lo
       JOIN marked head ON head.pid = lo.pid AND head.rn = 1
       JOIN marked hi ON hi.pid = lo.pid AND hi.rn = hi.n - 1
       LEFT JOIN heat ON heat.pid = lo.pid
       WHERE lo.rn = 2`,
    )
    .bind(opts.carId)
    .all<{
      pid: number;
      start_level: number;
      start_usable: number | null;
      from_level: number;
      from_energy: number;
      to_level: number;
      to_energy: number;
      heated: number;
    }>();
  const tickByPid = new Map(ticks.results.map((t) => [t.pid, t]));

  const points: HealthPoint[] = [];
  for (const r of rows.results) {
    const t = tickByPid.get(r.id);
    let spanPct: number;
    let energyKwh: number;
    if (t) {
      // A heated or cold-capped pack is a thermal measurement, however the span is taken.
      if (t.heated) continue;
      if (t.start_usable != null && t.start_usable < t.start_level) continue;
      const tickSpan = t.to_level - t.from_level;
      const tickEnergy = t.to_energy - t.from_energy;
      // Ticks are the better measurement, so a session that has them is measured
      // that way or not at all: the endpoints it would otherwise fall back to
      // are the very numbers the trimmed final percent was taken out of.
      if (!(tickSpan >= MIN_TICK_SPAN && tickEnergy > 0)) continue;
      spanPct = tickSpan;
      energyKwh = tickEnergy;
    } else {
      const socDelta = r.end_soc - r.start_soc;
      if (socDelta < MIN_ENDPOINT_SPAN) continue;
      spanPct = socDelta;
      energyKwh = r.energy;
    }
    const capacityKwh = (energyKwh / spanPct) * 100;
    // Guard against implausible values from partial or interrupted sessions.
    if (!(capacityKwh > 10 && capacityKwh < 250)) continue;
    const rangeAt100 = r.end_range != null && r.end_soc > 0 ? (r.end_range / r.end_soc) * 100 : null;
    points.push({ at: r.at, odometerKm: r.odometer, capacityKwh, rangeAt100Km: rangeAt100, spanPct, energyKwh });
  }

  const lastAt = points[points.length - 1]?.at;
  let recent = lastAt != null ? points.filter((p) => p.at >= lastAt - HEALTH_WINDOW_MS) : [];
  if (recent.length < HEALTH_WINDOW_MIN) recent = points.slice(-HEALTH_FALLBACK_SESSIONS);
  const firstAt = points[0]?.at;
  let earliest = firstAt != null ? points.filter((p) => p.at <= firstAt + HEALTH_WINDOW_MS) : [];
  if (earliest.length < HEALTH_WINDOW_MIN) earliest = points.slice(0, HEALTH_FALLBACK_SESSIONS);

  const currentCapacityKwh = fitCapacityKwh(recent);
  const originalCapacityKwh = fitCapacityKwh(earliest);

  // The first sessions on record are only as old as the data, not the car —
  // logging that starts three years in bakes those years' loss into the
  // baseline. The VIN's as-new figure reaches back to the factory, so where it
  // resolves it carries the honest since-new number. It stays approximate
  // (community data, and the measurement itself scatters), which is the DTO's
  // and the UI's caveat to carry. Where the VIN leaves several packs possible,
  // the owner's pick in the car's settings outranks the blended guess.
  const car = await db
    .prepare(
      "SELECT c.vin, s.usable_when_new_kwh AS chosen FROM cars c " +
        "LEFT JOIN car_settings s ON s.car_id = c.id WHERE c.id = ?",
    )
    .bind(opts.carId)
    .first<{ vin: string; chosen: number | null }>();
  const newCapacityKwh = car ? (car.chosen ?? decodeVin(car.vin).usableWhenNewKwh) : null;

  const currentRange = recent.map((p) => p.rangeAt100Km).filter((v): v is number => v != null);

  return {
    points: points.map(({ at, odometerKm, capacityKwh, rangeAt100Km }) => ({
      at,
      odometerKm,
      capacityKwh,
      rangeAt100Km,
    })),
    currentCapacityKwh,
    originalCapacityKwh,
    degradationPercent:
      currentCapacityKwh != null && originalCapacityKwh != null && originalCapacityKwh > 0
        ? ((originalCapacityKwh - currentCapacityKwh) / originalCapacityKwh) * 100
        : null,
    newCapacityKwh,
    degradationFromNewPercent:
      currentCapacityKwh != null && newCapacityKwh != null
        ? ((newCapacityKwh - currentCapacityKwh) / newCapacityKwh) * 100
        : null,
    currentRangeAt100Km: currentRange.length > 0 ? currentRange.reduce((a, b) => a + b, 0) / currentRange.length : null,
  };
}

/**
 * Vampire drain: range lost while the car sat idle between a drive ending and
 * the next drive or charge starting.
 */
export async function vampireDrain(
  db: SqlDatabase,
  opts: { carId: number; minHours: number; preferredRange: PreferredRange },
): Promise<VampireDrainDto> {
  const rangeCol = opts.preferredRange === "ideal" ? "ideal_battery_range_km" : "rated_battery_range_km";

  // Idle stretches are the gaps between consecutive drives, ignoring any gap
  // that contains a charge (which would mask the drain). The stretch's last
  // range is the latest reading that has one up to the next drive's start: a
  // drive whose origin was reconstructed starts at a synthetic position with
  // no range, and the parked reading it was copied from stands in.
  const rows = await db
    .prepare(
      `WITH ends AS (
         SELECT d.id, d.end_date_at AS from_at, d.end_position_id,
                LEAD(d.start_date_at) OVER (ORDER BY d.start_date_at, d.id) AS to_at
         FROM drives d WHERE d.car_id = ?1 AND d.end_date_at IS NOT NULL
       )
       SELECT e.from_at, e.to_at, p1.date_at AS start_read_at, p2.date_at AS end_read_at,
              p1.${rangeCol} AS start_range, p2.${rangeCol} AS end_range,
              p1.battery_level AS start_soc, p2.battery_level AS end_soc,
              p1.latitude, p1.longitude
       FROM ends e
       JOIN positions p1 ON p1.id = e.end_position_id
       JOIN positions p2 ON p2.id = (
         SELECT p.id FROM positions p
         WHERE p.car_id = ?1 AND p.date_at > e.from_at AND p.date_at <= e.to_at AND p.${rangeCol} IS NOT NULL
         ORDER BY p.date_at DESC LIMIT 1
       )
       WHERE e.to_at IS NOT NULL
         AND (e.to_at - e.from_at) >= ?2
         AND (p2.date_at - p1.date_at) >= ?2
         AND p1.${rangeCol} IS NOT NULL AND p2.${rangeCol} IS NOT NULL
         AND NOT EXISTS (
           SELECT 1 FROM charging_processes cp
           WHERE cp.car_id = ?1 AND cp.start_date_at BETWEEN e.from_at AND e.to_at
         )
       ORDER BY e.from_at DESC LIMIT 200`,
    )
    .bind(opts.carId, opts.minHours * 3_600_000)
    .all<{
      from_at: number;
      to_at: number;
      start_read_at: number;
      end_read_at: number;
      start_range: number;
      end_range: number;
      start_soc: number | null;
      end_soc: number | null;
      latitude: number | null;
      longitude: number | null;
    }>();

  const periods = rows.results.map((r) => {
    // Over the time between the two readings, not the whole stretch: the last
    // reading can be minutes after parking (before a drive whose origin was
    // reconstructed), and two days of "drain" from five minutes of readings
    // came out as next to none.
    const hours = (r.end_read_at - r.start_read_at) / 3_600_000;
    const rangeLostKm = r.start_range - r.end_range;
    return {
      fromAt: r.from_at,
      toAt: r.to_at,
      hours,
      rangeLostKm,
      rangeLostPerHourKm: hours > 0 ? rangeLostKm / hours : null,
      socLost: r.start_soc != null && r.end_soc != null ? r.start_soc - r.end_soc : null,
      latitude: r.latitude,
      longitude: r.longitude,
    };
  });

  const losses = periods.filter((p) => p.rangeLostPerHourKm != null).map((p) => p.rangeLostPerHourKm!);
  return {
    periods,
    averageLossPerHourKm: losses.length > 0 ? losses.reduce((a, b) => a + b, 0) / losses.length : null,
  };
}

/**
 * State of charge over a window. Averaged into fixed buckets so a year of
 * samples is one small response rather than a hundred thousand points.
 *
 * The high-SoC share is over *sampled* buckets, not wall-clock time: a sleeping
 * car reports nothing, so there is no sample to attribute that time to.
 */
export async function chargeLevel(
  db: SqlDatabase,
  opts: { carId: number; from: number; to: number; points: number; highSocThreshold: number },
): Promise<ChargeLevelDto> {
  const bucketMs = bucketWidthFor(opts.from, opts.to, opts.points);

  const rows = await db
    .prepare(
      `SELECT CAST(date_at / ?4 AS INTEGER) AS bucket,
              AVG(battery_level) AS level, AVG(usable_battery_level) AS usable
       FROM positions
       WHERE car_id = ?1 AND date_at >= ?2 AND date_at < ?3 AND battery_level IS NOT NULL
       GROUP BY bucket ORDER BY bucket`,
    )
    .bind(opts.carId, opts.from, opts.to, bucketMs)
    .all<{ bucket: number; level: number | null; usable: number | null }>();

  const extremes = await db
    .prepare(
      `SELECT MIN(battery_level) AS low, MAX(battery_level) AS high, AVG(battery_level) AS mean
       FROM positions
       WHERE car_id = ?1 AND date_at >= ?2 AND date_at < ?3 AND battery_level IS NOT NULL`,
    )
    .bind(opts.carId, opts.from, opts.to)
    .first<{ low: number | null; high: number | null; mean: number | null }>();

  const points = rows.results.map((r) => ({
    at: r.bucket * bucketMs,
    batteryLevel: r.level,
    usableBatteryLevel: r.usable,
  }));
  const high = points.filter((p) => p.batteryLevel != null && p.batteryLevel >= opts.highSocThreshold);

  return {
    from: opts.from,
    to: opts.to,
    bucketMs,
    points,
    minLevel: extremes?.low ?? null,
    maxLevel: extremes?.high ?? null,
    averageLevel: extremes?.mean ?? null,
    highSocShare: points.length > 0 ? high.length / points.length : null,
    highSocThreshold: opts.highSocThreshold,
  };
}
