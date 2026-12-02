/**
 * Which charging sessions can measure the pack's capacity, and what one of
 * them measures. The battery-health query (`battery.ts`) builds on these.
 */

/** A session must add more than this, kWh, to be measured. */
export const MIN_MEASURABLE_KWH = 1;
/** A session must gain at least this many battery-level points to be measured. */
export const MIN_MEASURABLE_SPAN_PCT = 5;
/** Plausible capacities lie strictly between these, kWh. */
const MIN_PLAUSIBLE_KWH = 10;
const MAX_PLAUSIBLE_KWH = 250;

/**
 * The SQL condition on `charging_processes` for a session worth measuring; `?1`
 * is the car id. Completed, more than 1 kWh added, both levels known, and at
 * least 5 points gained. The columns are unqualified so the condition reads the
 * same in a query that aliases the table and in a bare sub-select over it.
 */
export function measurableSessionsWhere(): string {
  return (
    "car_id = ?1" +
    " AND end_date_at IS NOT NULL" +
    ` AND charge_energy_added > ${MIN_MEASURABLE_KWH}` +
    " AND start_battery_level IS NOT NULL" +
    " AND end_battery_level IS NOT NULL" +
    ` AND end_battery_level - start_battery_level >= ${MIN_MEASURABLE_SPAN_PCT}`
  );
}

/** The capacity, kWh, a session measures from the energy it took and the battery-level points it gained. */
export function capacityFromSpan(energyKwh: number, levelGainPct: number): number {
  return (energyKwh / levelGainPct) * 100;
}

/** Whether a measured capacity, kWh, is believable: strictly between 10 and 250 kWh. */
export function isPlausibleCapacity(kwh: number): boolean {
  return kwh > MIN_PLAUSIBLE_KWH && kwh < MAX_PLAUSIBLE_KWH;
}

/** The range, km, a full pack would give, from the range and level a session ended on; null when unknown. */
export function rangeAtFull(endRangeKm: number | null, endLevelPct: number | null): number | null {
  if (endRangeKm == null || endLevelPct == null || !(endLevelPct > 0)) return null;
  return (endRangeKm / endLevelPct) * 100;
}
