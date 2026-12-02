/**
 * Miles in a kilometre. The one copy of the factor: the server's conversions
 * (`src/core/convert.ts`) and the web app's display (`app/lib/units.ts`) both use
 * it, so a reading converted one way and back lands where it started.
 */
export const MILES_PER_KM = 0.62137119223733;
