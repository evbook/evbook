/**
 * Unit conversions between Tesla's imperial readings and EVBook's stored metric
 * ones. Every function passes a missing value (null or undefined) through as
 * null; zero is a value and converts like any other.
 */
import { MILES_PER_KM } from "@shared/units";

/**
 * Rounds to `decimals` places, the nearest value, halves away from zero.
 * `decimals` 0 gives a whole number. Never returns -0.
 */
function roundHalfAwayFromZero(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  const rounded = Math.round(Math.abs(value) * factor) / factor;
  return value < 0 && rounded !== 0 ? -rounded : rounded;
}

/** Speed in mph to km/h, as a whole number; null when missing. */
export function mphToKmh(speed: number | null | undefined): number | null {
  if (speed == null) return null;
  return roundHalfAwayFromZero(speed / MILES_PER_KM, 0);
}

/** Miles to kilometres at `decimals` places; null when missing. */
export function milesToKm(distance: number | null | undefined, decimals: number): number | null {
  if (distance == null) return null;
  return roundHalfAwayFromZero(distance / MILES_PER_KM, decimals);
}

/** Kilometres to miles at `decimals` places; null when missing. */
export function kmToMiles(distance: number | null | undefined, decimals: number): number | null {
  if (distance == null) return null;
  return roundHalfAwayFromZero(distance * MILES_PER_KM, decimals);
}
