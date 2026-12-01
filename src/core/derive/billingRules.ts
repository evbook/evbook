/**
 * The billing rules `cost.ts` applies before any tariff: when a session is
 * free, how much grid energy a metered session is billed for, and how a
 * per-minute session's time is counted.
 */

/** Whether the session costs nothing whatever the tariff says. */
export function isFreeSession(freeSupercharging: boolean, fastChargerType: string | null): boolean {
  return freeSupercharging && fastChargerType?.startsWith("Tesla") === true;
}

/** The grid energy billed for a session whose car reported what it drew, kWh. */
export function meteredGridKwh(energyAdded: number | null, energyUsed: number): number {
  return Math.max(energyAdded ?? 0, energyUsed);
}

/** The minutes billed between two moments. */
export function billableMinutes(fromMs: number, toMs: number): number {
  return Math.round((toMs - fromMs) / 60_000);
}
