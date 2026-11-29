/** Unit conversions — 1:1 port of TeslaMate's lib/teslamate/convert.ex. */

const KM_FACTOR = 0.62137119223733;

function roundTo(value: number, precision: number): number {
  if (precision === 0) return Math.round(value);
  const f = 10 ** precision;
  return Math.round(value * f) / f;
}

export function mphToKmh(mph: number | null | undefined): number | null {
  if (mph == null) return null;
  return Math.round(mph / KM_FACTOR);
}

export function milesToKm(mi: number | null | undefined, precision: number): number | null {
  if (mi == null) return null;
  return roundTo(mi / KM_FACTOR, precision);
}

export function kmToMiles(km: number | null | undefined, precision: number): number | null {
  if (km == null) return null;
  return roundTo(km * KM_FACTOR, precision);
}
