import { obj } from "../provider/reading";
import { VehicleData } from "../tesla/wire";

/**
 * The car state machine's stored state (clean-room-specs/M5 R80–R82): plain
 * JSON, with a format version inside, kept by the vehicle actor under
 * `MACHINE_STATE_KEY` and carried by an import between its slices.
 */

/** The actor storage key. Not `fsm`: that held the previous format, which is never read (R80). */
export const MACHINE_STATE_KEY = "machine";
/** The previous format's key: deleted unread whenever it is present. */
export const LEGACY_STATE_KEY = "fsm";
export const MACHINE_STATE_VERSION = 1;

/**
 * Where the machine stands. Each is also the public label (R1), except that a
 * drive keeps its `driving` label while unreachable (`drive.lost`).
 */
export type Phase =
  "unknown" | "asleep" | "offline" | "online" | "falling_asleep" | "driving" | "charging" | "updating";

export const PHASES: readonly Phase[] = [
  "unknown",
  "asleep",
  "offline",
  "online",
  "falling_asleep",
  "driving",
  "charging",
  "updating",
];

export interface OpenDrive {
  /** The `drives` row. 0 only between the step that opens it and the write that returns its id. */
  id: number;
  /**
   * Consecutive unreachable answers since the last full reading (R40). 0 while
   * the car answers; at `DRIVE_LOST_FAST_CHECKS` it is offline-while-driving.
   */
  lost: number;
}

export interface MachineState {
  version: typeof MACHINE_STATE_VERSION;
  phase: Phase;
  /** When the car entered its current label (R2). */
  since: number;
  /** The car's last activity (R30); the idle clock runs from here. */
  idleSince: number;
  /** Consecutive online status reads, a credited wake included (R12, R13). */
  onlineReads: number;
  /** When the first of those came: a second confirms only within R12's window (amendment A4). */
  firstOnlineAt: number | null;
  /**
   * A cold start of a car with a past: until its first accepted full reading,
   * even an `unknown` car needs R12's two online status reads (R81).
   */
  confirmWake: boolean;
  /** A live cold start: rows the previous state left open are dealt with on the first accepted full reading (R81). */
  leftovers: boolean;
  /** The last full reading accepted: every live figure and the stale test (R65). */
  last: VehicleData | null;
  /** The last reading that showed the car not driving, and not charging (R64). */
  restDriveAt: number | null;
  restChargeAt: number | null;
  drive: OpenDrive | null;
  chargeId: number | null;
  updateId: number | null;
  /** A drive timed out while unreachable (R41): the next full reading still runs R43's range check. */
  lostDrive: boolean;
  /** When the location trail writes its next position (M6 R9–R12); null when its clock is not running. */
  trailDueAt: number | null;
}

export interface FreshOptions {
  /** Apply R12's confirmation even while `unknown` (a live cold start of a car that has a past). */
  confirmWake?: boolean;
  /** Deal with rows a previous state left open (live only; never in replay). */
  leftovers?: boolean;
}

/** The state of a car with nothing stored: `unknown`, idle clock and label time at `now` (R81). */
export function freshState(now: number, options: FreshOptions = {}): MachineState {
  return {
    version: MACHINE_STATE_VERSION,
    phase: "unknown",
    since: now,
    idleSince: now,
    onlineReads: 0,
    firstOnlineAt: null,
    confirmWake: options.confirmWake ?? false,
    leftovers: options.leftovers ?? false,
    last: null,
    restDriveAt: null,
    restChargeAt: null,
    drive: null,
    chargeId: null,
    updateId: null,
    lostDrive: false,
    trailDueAt: null,
  };
}

/** The public label (R1). */
export function labelOf(state: MachineState | null): Phase {
  return state?.phase ?? "unknown";
}

/** Whether the car is known to be awake, so a wake command would be wasted (R53). */
export function isAwake(state: MachineState | null): boolean {
  const phase = labelOf(state);
  return phase !== "unknown" && phase !== "asleep" && phase !== "offline";
}

/** The machine's coarse situation, for a poller's error back-off and the replay (M5 Callers). */
export type Situation = "driving" | "charging" | "online" | "asleep" | "offline" | "other";

export function situationOf(state: MachineState | null): Situation {
  switch (state?.phase) {
    case "driving":
    case "charging":
    case "online":
    case "asleep":
    case "offline":
      return state.phase;
    default:
      return "other";
  }
}

// ---- validation (R80) ----

const isNum = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isNumOrNull = (value: unknown): value is number | null => value === null || isNum(value);
const isPosNum = (value: unknown): value is number => isNum(value) && value > 0;
const isPosNumOrNull = (value: unknown): value is number | null => value === null || isPosNum(value);
const isObject = (value: unknown): value is Record<string, unknown> => obj(value) !== null;

/**
 * A stored value as this version's state, or null when it is not one: absent,
 * another version, or anything that fails validation is treated as no state.
 */
export function parseMachineState(raw: unknown): MachineState | null {
  if (!isObject(raw) || raw.version !== MACHINE_STATE_VERSION) return null;
  if (typeof raw.phase !== "string" || !PHASES.includes(raw.phase as Phase)) return null;
  if (!isNum(raw.since) || !isNum(raw.idleSince) || !isNum(raw.onlineReads) || raw.onlineReads < 0) return null;
  if (typeof raw.confirmWake !== "boolean" || typeof raw.leftovers !== "boolean") return null;
  if (typeof raw.lostDrive !== "boolean") return null;
  if (!isNumOrNull(raw.restDriveAt) || !isNumOrNull(raw.restChargeAt)) return null;
  if (!isPosNumOrNull(raw.chargeId) || !isPosNumOrNull(raw.updateId) || !isNumOrNull(raw.trailDueAt)) return null;
  const firstOnlineAt = raw.firstOnlineAt ?? null;
  if (!isNumOrNull(firstOnlineAt)) return null;

  let drive: OpenDrive | null = null;
  if (raw.drive !== null) {
    if (!isObject(raw.drive) || !isPosNum(raw.drive.id) || !isNum(raw.drive.lost) || raw.drive.lost < 0) return null;
    drive = { id: raw.drive.id, lost: raw.drive.lost };
  }

  let last: VehicleData | null = null;
  if (raw.last !== null) {
    const parsed = VehicleData.safeParse(raw.last);
    if (!parsed.success) return null;
    last = parsed.data;
  }

  const phase = raw.phase as Phase;
  // The open row a phase stands for must be there.
  if (phase === "driving" && !drive) return null;
  if (phase === "charging" && raw.chargeId === null) return null;
  if (phase === "updating" && raw.updateId === null) return null;

  return {
    version: MACHINE_STATE_VERSION,
    phase,
    since: raw.since,
    idleSince: raw.idleSince,
    onlineReads: raw.onlineReads,
    firstOnlineAt,
    confirmWake: raw.confirmWake,
    leftovers: raw.leftovers,
    last,
    restDriveAt: raw.restDriveAt,
    restChargeAt: raw.restChargeAt,
    drive,
    chargeId: raw.chargeId,
    updateId: raw.updateId,
    lostDrive: raw.lostDrive,
    trailDueAt: raw.trailDueAt,
  };
}
