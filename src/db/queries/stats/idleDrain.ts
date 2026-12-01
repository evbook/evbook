import type { PreferredRange, VampireDrainDto } from "@shared/api-types";
import type { SqlDatabase } from "../../../platform/ports";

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
