/**
 * Which charging sessions can measure the pack's capacity, and what one of
 * them measures.
 */

/** The SQL condition on `charging_processes` for a session worth measuring; `?1` is the car id. */
export function measurableSessionsWhere(): string {
  throw new Error("clean-room: not implemented");
}

/** The capacity, kWh, a session measures from the energy it took and the battery-level points it gained. */
export function capacityFromSpan(_energyKwh: number, _levelGainPct: number): number {
  throw new Error("clean-room: not implemented");
}

/** Whether a measured capacity, kWh, is believable. */
export function isPlausibleCapacity(_kwh: number): boolean {
  throw new Error("clean-room: not implemented");
}

/** The range, km, a full pack would give, from the range and level a session ended on; null when unknown. */
export function rangeAtFull(_endRangeKm: number | null, _endLevelPct: number): number | null {
  throw new Error("clean-room: not implemented");
}
