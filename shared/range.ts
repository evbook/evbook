/**
 * Real-world range: how far the car goes on a full battery, measured from the
 * driving rather than taken from the car's own estimate.
 *
 * It is the distance driven divided by the share of the battery the drives used —
 * 300 km on 75 points of charge is 400 km on a hundred. No capacity and no
 * efficiency constant goes into it, so it means the same thing for every make,
 * and it holds whatever the car spent on the way: heating, the cold, motorway
 * speed. That is the point of it — the car's rated figure leaves all of those out.
 *
 * The state of charge is read in whole percent, so one drive's share is rounded
 * by up to a point at each end. Summed over the drives in a period the roundings
 * mostly cancel, because one drive's end is roughly the next one's start; over a
 * few points they do not, and 10 km on 1 % would read as 1,000 km of range.
 */

/** Below this many points of charge used, range is reported as unknown rather than as a number. */
export const MIN_RANGE_SOC_POINTS = 5;

/**
 * Kilometres on a full battery, or null when too little charge was used to divide
 * by. `distanceKm` must be the distance of the drives `socUsedPoints` was summed
 * over — only those with a reading at both ends.
 */
export function rangeAtFullKm(distanceKm: number | null, socUsedPoints: number | null): number | null {
  if (distanceKm == null || socUsedPoints == null || socUsedPoints < MIN_RANGE_SOC_POINTS) return null;
  return (distanceKm / socUsedPoints) * 100;
}
