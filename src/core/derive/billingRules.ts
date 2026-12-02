/** Rules the pricing code (`cost.ts`) applies to a charging session before and around any tariff. */

/**
 * Whether the session costs nothing, whatever the place or tariff says: the car
 * has free Supercharging and the session's fast charger type starts with `Tesla`.
 */
export function isFreeSession(freeSupercharging: boolean, fastChargerType: string | null): boolean {
  return freeSupercharging && fastChargerType != null && fastChargerType.startsWith("Tesla");
}

/**
 * The grid energy, kWh, a session is billed for when the car measured what it
 * drew: the larger of energy added and energy used, an unknown energy added
 * counting as 0. A measurement, not an estimate.
 */
export function meteredGridKwh(energyAdded: number | null, energyUsed: number): number {
  return Math.max(energyAdded ?? 0, energyUsed);
}

const MS_PER_MINUTE = 60_000;

/**
 * The minutes billed between two moments, both epoch ms: the span's length to
 * the nearest whole minute, an exact half minute rounding up. Worked in whole
 * milliseconds so a half is exactly a half.
 */
export function billableMinutes(fromMs: number, toMs: number): number {
  return Math.floor((toMs - fromMs + MS_PER_MINUTE / 2) / MS_PER_MINUTE);
}
