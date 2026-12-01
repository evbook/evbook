/** Rules applied to a charging session before any tariff. */

/** Whether the session costs nothing, whatever the tariff says. */
export function isFreeSession(_freeSupercharging: boolean, _fastChargerType: string | null): boolean {
  throw new Error("clean-room: not implemented");
}

/** The grid energy, kWh, a metered session is billed for. */
export function meteredGridKwh(_energyAdded: number | null, _energyUsed: number): number {
  throw new Error("clean-room: not implemented");
}

/** The minutes billed between two moments, both epoch ms. */
export function billableMinutes(_fromMs: number, _toMs: number): number {
  throw new Error("clean-room: not implemented");
}
