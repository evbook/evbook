/**
 * The sleep settings' bounds and the choices Settings offers (clean-room-specs
 * M5 R90, R95), in one place so the API's validation and the UI's options
 * cannot drift apart.
 */

/** Minutes of silence before a car falls asleep; under about 12 a Tesla never does. */
export const SILENCE_MINUTES_RANGE = { min: 12, max: 90 } as const;
/** Minutes idle before EVBook lets a car fall asleep. */
export const IDLE_MINUTES_RANGE = { min: 3, max: 60 } as const;

/** The idle times offered, the default (15) and the e2e story's 20 among them. */
export const IDLE_MINUTE_CHOICES: readonly number[] = [3, 5, 10, 15, 20, 30, 45, 60];
/** The silence times offered, the default (21) among them. */
export const SILENCE_MINUTE_CHOICES: readonly number[] = [12, 15, 21, 30, 45, 60, 90];

/** Whether a value lies within a range, ends included. */
export function withinMinutes(range: { min: number; max: number }, minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= range.min && minutes <= range.max;
}
