/**
 * Which charging sessions can measure the pack's capacity, and the capacity
 * and full-charge range one of them measures.
 */

/** The SQL condition on `charging_processes` for a session worth measuring; `?1` is the car id. */
export function measurableSessionsWhere(): string {
  return `car_id = ?1 AND end_date_at IS NOT NULL AND charge_energy_added > 1
   AND start_battery_level IS NOT NULL AND end_battery_level IS NOT NULL
   AND end_battery_level - start_battery_level >= 5`;
}

/** The capacity a session measures: the energy it took over the share of the pack it filled, kWh. */
export function capacityFromSpan(energyKwh: number, spanPct: number): number {
  return (energyKwh / spanPct) * 100;
}

/** Whether a measured capacity is believable rather than a partial or interrupted session's. */
export function isPlausibleCapacity(kwh: number): boolean {
  return kwh > 10 && kwh < 250;
}

/** The range a full pack would give, from the range and level a session ended on; null when unknown. */
export function rangeAtFull(endRangeKm: number | null, endSoc: number): number | null {
  return endRangeKm != null && endSoc > 0 ? (endRangeKm / endSoc) * 100 : null;
}
