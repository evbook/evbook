import { readingTime } from "../tesla/payload";
import type { VehicleData } from "../tesla/wire";

/**
 * The fixed numbers and the reading tests the car state machine runs on
 * (clean-room-specs/M5). Pure: nothing here reads a clock or the network.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Seconds until the next poll, by situation (M5 R10), in milliseconds. */
export const CADENCE = {
  /** Asleep or offline, steady. */
  steadyAsleep: 60 * SECOND,
  /** The second of R12's two online status reads comes this long after the first. */
  confirmWake: 15 * SECOND,
  /** Online and parked, below the idle threshold, or blocked by a busy blocker. */
  online: 15 * SECOND,
  /** Online, blocked by sentry mode, preconditioning or dog mode. */
  blockedSlow: 30 * SECOND,
  driving: 2.5 * SECOND,
  /** A drive's first ~80 s unreachable (R40). */
  driveLostFast: 5 * SECOND,
  /** A drive unreachable after that (R40). */
  driveLostSlow: 60 * SECOND,
  updating: 15 * SECOND,
  /** Updating, but the reading carried no software-update block. */
  updatingNoBlock: 5 * SECOND,
  /** Right after resume from falling asleep. */
  resumed: 1 * SECOND,
  /** After a stale reading (R65). */
  stale: 2 * SECOND,
  /**
   * Every "≤ 10 s" re-check of R10. The spec leaves 5–10 s open; the slower end
   * costs fewer status reads, and each of these is followed by a read R11 allows
   * for the situation reached, so none can wake the car.
   */
  recheck: 10 * SECOND,
} as const;

/**
 * R12 as amended (A4): the second online status read confirms a wake only
 * within this long of the first; a later one counts as a new first.
 */
export const CONFIRM_WINDOW_MS = 30 * SECOND;

/** The next poll when handling a reading was cut short by the step bound (R69, M6 R6). */
export const STEP_BOUND_WAIT_MS = 15 * SECOND;
/** The drive timeout (R41), also the replay's floor for a gap that means sleep. */
export const DRIVE_TIMEOUT_MS = 15 * MINUTE;
/**
 * Unreachable answers a drive tolerates on the fast re-check: the first, then
 * sixteen more 5 s apart (R40). The seventeenth makes it offline-while-driving.
 */
export const DRIVE_LOST_FAST_CHECKS = 17;

/** R43: a rise in ideal range above this many miles, over at least `MIN_CHARGE_GAP_MS`, was a charge. */
export const OFFLINE_CHARGE_MIN_GAIN_MI = 5;
export const OFFLINE_CHARGE_MIN_GAP_MS = 5 * MINUTE;

/** The car's sleep settings (`car_settings`), as this module reads them. */
export interface SleepSettings {
  suspend_min: number;
  suspend_after_idle_min: number;
  req_not_unlocked: boolean;
}

/** R91: a car with no `car_settings` row. */
export const DEFAULT_SLEEP_SETTINGS: SleepSettings = {
  suspend_min: 21,
  suspend_after_idle_min: 15,
  req_not_unlocked: false,
};

/** The settings in effect, with anything missing or unusable at its default (R91). */
export function sleepSettings(raw: unknown): SleepSettings {
  const row = (raw ?? {}) as Partial<Record<keyof SleepSettings, unknown>>;
  const minutes = (value: unknown, fallback: number) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
  return {
    suspend_min: minutes(row.suspend_min, DEFAULT_SLEEP_SETTINGS.suspend_min),
    suspend_after_idle_min: minutes(row.suspend_after_idle_min, DEFAULT_SLEEP_SETTINGS.suspend_after_idle_min),
    req_not_unlocked: row.req_not_unlocked === true || row.req_not_unlocked === 1,
  };
}

// ---- what a reading shows ----

/** A reading's own time (M4's rule): the drive-state timestamp, else the vehicle-state one, else now. */
export function readingAt(v: VehicleData, now: number): number {
  return readingTime(v) ?? now;
}

/** The car is in gear: `D`, `N` or `R` (R35, R37). */
export function inGear(v: VehicleData): boolean {
  const shift = v.drive_state?.shift_state;
  return shift === "D" || shift === "N" || shift === "R";
}

/** The car is parked as far as a drive is concerned: `P`, or no shift state at all (R38). */
export function parked(v: VehicleData): boolean {
  const shift = v.drive_state?.shift_state;
  return shift == null || shift === "P";
}

/** A charging session is under way: `Starting` or `Charging` (R35, R44). */
export function charging(v: VehicleData): boolean {
  const state = v.charge_state?.charging_state;
  return state === "Starting" || state === "Charging";
}

/** A software update is being installed (R35, R46). */
export function installing(v: VehicleData): boolean {
  return v.vehicle_state?.software_update?.status === "installing";
}

/** Ideal range in the API's miles, or null. */
export function idealMiles(v: VehicleData | null): number | null {
  return v?.charge_state?.ideal_battery_range ?? null;
}

/**
 * R10's charging cadence: 250 ÷ charger kW seconds, halves rounding up,
 * clamped to 5–20 s; 5 s when the power is unknown or not above 0.
 */
export function chargingIntervalMs(chargerKw: number | null | undefined): number {
  if (chargerKw == null || !Number.isFinite(chargerKw) || chargerKw <= 0) return 5_000;
  const seconds = Math.floor(250 / chargerKw + 0.5);
  return Math.min(20, Math.max(5, seconds)) * 1_000;
}

// ---- sleep blockers (R31, R32) ----

export type BlockerCode =
  | "occupantInside"
  | "drawingPower"
  | "doorAjar"
  | "bootOrFrunkAjar"
  | "sentryWatching"
  | "petClimateOn"
  | "cabinConditioning"
  | "updateDownloading"
  | "leftUnlocked";

export interface Blocker {
  code: BlockerCode;
  /** What the card, the summary's `sleepBlocker` and a suspend refusal say. */
  message: string;
  /** How soon an online car held awake by this is read again (R10). */
  cadenceMs: number;
  /** Whether seeing it counts as the car's activity (R30): every blocker but "leftUnlocked". */
  activity: boolean;
}

const sleepBlockerDetails: Record<BlockerCode, Omit<Blocker, "code">> = {
  occupantInside: { message: "A driver is present in the car", cadenceMs: CADENCE.online, activity: true },
  drawingPower: { message: "The car is drawing power", cadenceMs: CADENCE.online, activity: true },
  doorAjar: { message: "A door is open", cadenceMs: CADENCE.online, activity: true },
  bootOrFrunkAjar: { message: "The trunk or frunk is open", cadenceMs: CADENCE.online, activity: true },
  sentryWatching: { message: "Sentry Mode is on", cadenceMs: CADENCE.blockedSlow, activity: true },
  petClimateOn: { message: "Dog Mode is on", cadenceMs: CADENCE.blockedSlow, activity: true },
  cabinConditioning: { message: "The car is preconditioning", cadenceMs: CADENCE.blockedSlow, activity: true },
  updateDownloading: { message: "A software update is downloading", cadenceMs: CADENCE.online, activity: true },
  leftUnlocked: {
    message: "Not locked, and this car must be locked before it may sleep",
    cadenceMs: CADENCE.online,
    activity: false,
  },
};

/** Any of `values` is a number above 0. A missing position never counts, so a set reported in part can still block. */
export function anyOpen(...values: unknown[]): boolean {
  return values.some((value) => typeof value === "number" && value > 0);
}

/**
 * What keeps the car from sleeping, by the last full reading and the car's
 * settings, or null. When several hold, the first in this fixed order is the
 * one reported, so the answer is the same every time (R32, E41).
 */
export function sleepBlocker(v: VehicleData | null, settings: SleepSettings): Blocker | null {
  if (!v) return null;
  const vs = v.vehicle_state;
  const update = vs?.software_update;
  const downloadPerc = update?.download_perc;
  const holds: [BlockerCode, boolean][] = [
    ["occupantInside", vs?.is_user_present === true],
    ["drawingPower", typeof v.drive_state?.power === "number" && v.drive_state.power > 0],
    ["doorAjar", anyOpen(vs?.df, vs?.pf, vs?.dr, vs?.pr)],
    ["bootOrFrunkAjar", anyOpen(vs?.ft, vs?.rt)],
    ["sentryWatching", vs?.sentry_mode === true],
    ["petClimateOn", v.climate_state?.climate_keeper_mode === "dog"],
    ["cabinConditioning", v.climate_state?.is_preconditioning === true],
    ["updateDownloading", update?.status === "downloading" && typeof downloadPerc === "number" && downloadPerc < 100],
    ["leftUnlocked", settings.req_not_unlocked && vs?.locked === false],
  ];
  const found = holds.find(([, holding]) => holding);
  return found ? { code: found[0], ...sleepBlockerDetails[found[0]] } : null;
}
