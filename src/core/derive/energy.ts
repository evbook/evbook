/** Energy totals of a charging session, from its stored `charges` rows. */

/** One `charges` row, as far as the session totals need it. */
export interface ChargeSample {
  date_at: number;
  charger_power: number | null;
  charger_voltage: number | null;
  charger_actual_current: number | null;
  charger_phases: number | null;
  charge_energy_added: number | null;
  fast_charger_type?: string | null;
}

/** Energy drawn from the grid over the session, kWh, or null when unknown. */
export function calculateEnergyUsed(_rows: ChargeSample[]): number | null {
  throw new Error("clean-room: not implemented");
}

/** Energy that reached the battery over the session, kWh, or null when unknown. */
export function calculateEnergyAdded(_rows: ChargeSample[]): number | null {
  throw new Error("clean-room: not implemented");
}

/** The fast charger type the session reported, or null. */
export function modalFastChargerType(_rows: ChargeSample[]): string | null {
  throw new Error("clean-room: not implemented");
}
