import type { PreferredRange, VampireDrainDto } from "@shared/api-types";
import type { SqlDatabase } from "../../../platform/ports";

/** At most this many idle stretches are returned, newest first. */
export const MAX_IDLE_PERIODS = 200;

const MS_PER_HOUR = 3_600_000;

/** The `positions` range column for the preferred range kind: ideal, or rated for anything else. */
function rangeColumn(preferred: PreferredRange): "ideal_battery_range_km" | "rated_battery_range_km" {
  return preferred === "ideal" ? "ideal_battery_range_km" : "rated_battery_range_km";
}

interface StretchRow {
  from_at: number;
  to_at: number;
  start_reading_at: number;
  start_range: number;
  start_level: number | null;
  latitude: number | null;
  longitude: number | null;
  end_reading_at: number;
  end_range: number;
  end_level: number | null;
}

/**
 * Range lost while the car stood idle, per idle stretch at least `minHours` long.
 *
 * A stretch runs from the end of one completed drive to the start of the next
 * completed drive (drives in order of start time, then id). Its start reading is
 * the drive's end position; its end reading is the car's latest position with a
 * range after the stretch began and no later than it ended, which is the last
 * real parked reading when the next drive starts at a reconstructed origin with
 * no range. A stretch counts only when both readings have a range, the stretch
 * and the readings are each at least `minHours` apart, and no charging session
 * starts within it (ends included). One SQL statement; the newest 200 by
 * stretch start come back, and the average covers only those.
 */
export async function vampireDrain(
  db: SqlDatabase,
  opts: { carId: number; minHours: number; preferredRange: PreferredRange },
): Promise<VampireDrainDto> {
  const range = rangeColumn(opts.preferredRange);
  const minMs = opts.minHours * MS_PER_HOUR;
  const rows = await db
    .prepare(
      `WITH stretch AS (
         SELECT end_date_at AS from_at, end_position_id,
                LEAD(start_date_at) OVER (ORDER BY start_date_at, id) AS to_at
         FROM drives
         WHERE car_id = ?1 AND end_date_at IS NOT NULL
       ),
       started AS (
         SELECT s.from_at, s.to_at, sp.date_at AS start_reading_at, sp.${range} AS start_range,
                sp.battery_level AS start_level, sp.latitude AS latitude, sp.longitude AS longitude,
                (SELECT p.id FROM positions p
                  WHERE p.car_id = ?1 AND p.date_at > s.from_at AND p.date_at <= s.to_at
                    AND p.${range} IS NOT NULL
                  ORDER BY p.date_at DESC, p.id DESC LIMIT 1) AS end_position_id
         FROM stretch s
         JOIN positions sp ON sp.id = s.end_position_id
         WHERE s.to_at IS NOT NULL
           AND sp.${range} IS NOT NULL
           AND s.to_at - s.from_at >= ?2
           AND NOT EXISTS (
             SELECT 1 FROM charging_processes cp
             WHERE cp.car_id = ?1 AND cp.start_date_at >= s.from_at AND cp.start_date_at <= s.to_at
           )
       )
       SELECT st.from_at, st.to_at, st.start_reading_at, st.start_range, st.start_level,
              st.latitude, st.longitude,
              ep.date_at AS end_reading_at, ep.${range} AS end_range, ep.battery_level AS end_level
       FROM started st
       JOIN positions ep ON ep.id = st.end_position_id
       WHERE ep.date_at - st.start_reading_at >= ?2
       ORDER BY st.from_at DESC
       LIMIT ${MAX_IDLE_PERIODS}`,
    )
    .bind(opts.carId, minMs)
    .all<StretchRow>();

  const periods = rows.results.map((r) => {
    const hours = (r.end_reading_at - r.start_reading_at) / MS_PER_HOUR;
    const rangeLostKm = r.start_range - r.end_range;
    return {
      fromAt: r.from_at,
      toAt: r.to_at,
      hours,
      rangeLostKm,
      rangeLostPerHourKm: hours > 0 ? rangeLostKm / hours : null,
      socLost: r.start_level != null && r.end_level != null ? r.start_level - r.end_level : null,
      latitude: r.latitude,
      longitude: r.longitude,
    };
  });
  const rates = periods.map((p) => p.rangeLostPerHourKm).filter((x): x is number => x != null);
  return {
    periods,
    averageLossPerHourKm: rates.length > 0 ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
  };
}
