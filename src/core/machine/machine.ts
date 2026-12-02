import { readingTime } from "../tesla/payload";
import type { VehicleData } from "../tesla/wire";
import {
  CADENCE,
  CONFIRM_WINDOW_MS,
  DRIVE_LOST_FAST_CHECKS,
  DRIVE_TIMEOUT_MS,
  OFFLINE_CHARGE_MIN_GAIN_MI,
  OFFLINE_CHARGE_MIN_GAP_MS,
  chargingIntervalMs,
  charging,
  idealMiles,
  inGear,
  installing,
  parked,
  readingAt,
  sleepBlocker,
  type SleepSettings,
} from "./rules";
import { labelOf, type MachineState, type Phase } from "./state";

/**
 * The car state machine (clean-room-specs/M5): pure decisions, no I/O. The
 * runtime (and the import's replay) hands it one event at a time and carries
 * out what it answers through the executor (`executor.ts`).
 *
 * One event can take several steps. A reading for a car that was unreachable
 * mid-drive may close the drive, bring the car online and open a charging
 * session; each of those is one step, and the executor writes and stores the
 * state after each, so a failed write never leaves the stored state claiming
 * something the database does not have. A step that is not `done` is followed
 * by another on the same event, from the state it produced.
 */

/** What a pass read, as the machine sees it. */
export type MachineEvent =
  /** A full reading, in Tesla's `vehicle_data` shape. */
  | { kind: "reading"; data: VehicleData }
  /** A status read, which never wakes the car. */
  | { kind: "status"; status: "online" | "asleep" | "offline" };

export interface StepContext {
  /** The wall clock live, the snapshot's time in replay. */
  now: number;
  settings: SleepSettings;
}

/** One write the machine asks for. Positions are buffered by the caller; everything else goes straight to the database. */
export type Effect =
  /** Make `state` the car's open `states` row from `at` (closing the previous one). */
  | { kind: "state"; state: "online" | "asleep" | "offline"; at: number }
  /** Refresh the car's identity columns from a reading. */
  | { kind: "identity"; reading: VehicleData }
  /**
   * One position from a reading: of drive `drive` (`"opened"`: the drive this
   * step opens, whose id the executor learns), or parked (`null`).
   */
  | { kind: "position"; reading: VehicleData; drive: number | "opened" | null }
  /** Open a drive at `at`; `first` and `restAt` are what live logging hands over (R37, R70). */
  | { kind: "openDrive"; at: number; first: VehicleData; restAt: number | null }
  /** Close a drive; `seenOverAt` bounds its end (R42, R43), live only. */
  | { kind: "closeDrive"; driveId: number; seenOverAt: number | null }
  /** Open a session with its position and first sample, atomically (R44). */
  | { kind: "openCharge"; at: number; reading: VehicleData; restAt: number | null }
  | { kind: "chargeSample"; sessionId: number; reading: VehicleData }
  | { kind: "completeCharge"; sessionId: number; seenOverAt: number | null }
  /** A session nobody saw, bracketed by two readings (R43). */
  | { kind: "reconstructCharge"; before: VehicleData; after: VehicleData; at: number }
  | { kind: "openUpdate"; at: number }
  | { kind: "finishUpdate"; updateId: number; version: string | null; at: number }
  | { kind: "cancelUpdate"; updateId: number }
  /**
   * A cold start's first accepted reading: close what the previous state left
   * open and the reading shows the car is not doing (R81).
   */
  | { kind: "leftovers"; driving: boolean; charging: boolean; updating: boolean };

export interface Step {
  state: MachineState;
  effects: Effect[];
  /** When to poll next, if this is the last step. */
  nextMs: number;
  /** False: run another step on the same event, from `state`. */
  done: boolean;
  /** The reading was older than the last one and ignored entirely (R65). */
  stale?: boolean;
}

/** Move to `phase`, moving the label time only when the label changes (R2). */
function enter(state: MachineState, phase: Phase, now: number): MachineState {
  return labelOf(state) === phase ? { ...state, phase } : { ...state, phase, since: now };
}

function done(state: MachineState, effects: Effect[], nextMs: number): Step {
  return { state, effects, nextMs, done: true };
}

function again(state: MachineState, effects: Effect[]): Step {
  return { state, effects, nextMs: CADENCE.online, done: false };
}

/** One step of handling `event`. */
export function step(state: MachineState, event: MachineEvent, ctx: StepContext): Step {
  return event.kind === "status" ? statusStep(state, event.status, ctx) : readingStep(state, event.data, ctx);
}

// ---- full readings ----

/** R65: older than the last accepted reading, both timestamped. Equal is not stale. */
export function isStale(state: MachineState, v: VehicleData): boolean {
  const before = state.last?.drive_state?.timestamp;
  const at = v.drive_state?.timestamp;
  return before != null && at != null && at < before;
}

/**
 * What every accepted reading records, whichever step handles it: the reading
 * itself, the reset of R12's count, and the rest times (R64).
 */
function accept(state: MachineState, v: VehicleData, at: number): MachineState {
  return {
    ...state,
    last: v,
    onlineReads: 0,
    firstOnlineAt: null,
    confirmWake: false,
    restDriveAt: parked(v) ? at : state.restDriveAt,
    restChargeAt: charging(v) ? state.restChargeAt : at,
  };
}

function readingStep(state: MachineState, v: VehicleData, ctx: StepContext): Step {
  if (isStale(state, v)) return { state, effects: [], nextMs: CADENCE.stale, done: true, stale: true };
  const at = readingAt(v, ctx.now);
  // Kept from before this reading for R43's comparison.
  const previous = state.last;
  // A reading without a time of its own is stamped on `vehicle_state.timestamp`
  // at the caller's "now" (the snapshot's time in replay), not the wall clock
  // (review L4). Keeping `drive_state.timestamp` null preserves R65's staleness
  // rule while letting `readingTime(state.last)` work for R41/R43, trail rows,
  // `suspend()`, summaries, and DO storage reloads.
  v = readingTime(v) === null ? { ...v, vehicle_state: { ...v.vehicle_state, timestamp: at } } : v;
  const s = accept(state, v, at);
  switch (s.phase) {
    case "unknown":
    case "asleep":
    case "offline":
      return comeOnline(s, previous, v, at, ctx);
    case "online":
    case "falling_asleep":
      return awakeReading(s, v, at, ctx);
    case "driving":
      return drivingReading(s, previous, v, at, ctx);
    case "charging":
      return chargingReading(s, v, ctx);
    case "updating":
      return updatingReading(s, v, at, ctx);
  }
}

/**
 * R36: a full reading for a car not known awake makes it online: an `online`
 * row at the reading's time, the identity refreshed, one parked position. R35
 * then runs on the same reading (the next step).
 */
function comeOnline(
  state: MachineState,
  previous: VehicleData | null,
  v: VehicleData,
  at: number,
  ctx: StepContext,
): Step {
  // R43 for a drive that timed out offline: a range gain still was a charge.
  // It is a step of its own, so the state stored once that session exists
  // claims nothing the steps after it have not written yet (review H2).
  if (state.lostDrive) {
    const effects: Effect[] =
      previous && chargedWhileAway(previous, v, at, ctx.now)
        ? [{ kind: "reconstructCharge", before: previous, after: v, at: readingAt(previous, ctx.now) }]
        : [];
    return again({ ...state, lostDrive: false }, effects);
  }
  const effects: Effect[] = [];
  if (state.leftovers) {
    effects.push({ kind: "leftovers", driving: inGear(v), charging: charging(v), updating: installing(v) });
  }
  effects.push({ kind: "state", state: "online", at }, { kind: "identity", reading: v });
  // R36's parked position, unless this same reading opens a charging session
  // next: the session's own position is this reading, stored once (C3).
  if (!opensCharge(v)) effects.push({ kind: "position", reading: v, drive: null });
  // Coming awake from asleep or offline is activity; a fresh state already counts its creation (R30).
  const woke = state.phase === "asleep" || state.phase === "offline";
  const next: MachineState = {
    ...enter(state, "online", ctx.now),
    idleSince: woke ? ctx.now : state.idleSince,
    leftovers: false,
    lostDrive: false,
  };
  return again(next, effects);
}

/** R35: a reading for an awake car that opens a charging session (no install, not in gear, charging). */
function opensCharge(v: VehicleData): boolean {
  return charging(v) && !inGear(v) && !installing(v);
}

/** R43: the ideal range rose by more than 5 miles over at least 5 minutes. */
function chargedWhileAway(before: VehicleData, after: VehicleData, afterAt: number, now: number): boolean {
  const gain = (idealMiles(after) ?? NaN) - (idealMiles(before) ?? NaN);
  const gap = afterAt - readingAt(before, now);
  return gain > OFFLINE_CHARGE_MIN_GAIN_MI && gap >= OFFLINE_CHARGE_MIN_GAP_MS;
}

/** R35 and the sleep rules (R33, R34), for a car online or falling asleep. */
function awakeReading(state: MachineState, v: VehicleData, at: number, ctx: StepContext): Step {
  const { now, settings } = ctx;
  if (installing(v)) {
    return done(
      { ...enter(state, "updating", now), updateId: 0, idleSince: now },
      [{ kind: "openUpdate", at }],
      CADENCE.updating,
    );
  }
  if (inGear(v)) {
    return done(
      { ...enter(state, "driving", now), drive: { id: 0, lost: 0 }, idleSince: now },
      [
        { kind: "openDrive", at, first: v, restAt: state.restDriveAt },
        { kind: "position", reading: v, drive: "opened" },
      ],
      CADENCE.driving,
    );
  }
  if (charging(v)) {
    return done(
      { ...enter(state, "charging", now), chargeId: 0, idleSince: now },
      [{ kind: "openCharge", at, reading: v, restAt: state.restChargeAt }],
      chargingIntervalMs(v.charge_state?.charger_power),
    );
  }

  const blocker = sleepBlocker(v, settings);
  if (blocker) {
    const next = enter(state, "online", now);
    return done(blocker.activity ? { ...next, idleSince: now } : next, [], blocker.cadenceMs);
  }

  const silentMs = settings.suspend_min * 60_000;
  const parkedPosition: Effect = { kind: "position", reading: v, drive: null };
  // R34: a car already falling asleep is left alone again, idle threshold or not.
  if (state.phase === "falling_asleep") return done(state, [parkedPosition], silentMs);
  if (now - state.idleSince >= settings.suspend_after_idle_min * 60_000) {
    return done(enter(state, "falling_asleep", now), [parkedPosition], silentMs);
  }
  return done(state, [], CADENCE.online);
}

/** R38, R40, R43: a full reading while a drive is open. */
function drivingReading(
  state: MachineState,
  previous: VehicleData | null,
  v: VehicleData,
  at: number,
  ctx: StepContext,
): Step {
  const { now } = ctx;
  const drive = state.drive!;
  if (drive.lost >= DRIVE_LOST_FAST_CHECKS && previous) {
    // Back after an offline spell (R43): either way the drive closes, bounded by
    // this reading, and the car counts as just come online with it. Its
    // `online` row is still the open one (a drive lies inside it), and, as for
    // any drive that ends, R36's other writes are not repeated: so a session
    // nobody saw is the step's last write, and the state stored after it is
    // the step's whole outcome (review H2).
    const charged = chargedWhileAway(previous, v, at, now);
    if (charged || at - readingAt(previous, now) >= DRIVE_TIMEOUT_MS) {
      const effects: Effect[] = [{ kind: "closeDrive", driveId: drive.id, seenOverAt: at }];
      if (charged) {
        effects.push({ kind: "reconstructCharge", before: previous, after: v, at: readingAt(previous, now) });
      }
      // Record the arriving parked reading unless it immediately opens a session (mirrors R36/C3).
      if (!opensCharge(v)) effects.push({ kind: "position", reading: v, drive: null });
      return again({ ...enter(state, "online", now), drive: null, idleSince: now }, effects);
    }
  }

  // Any full reading while driving is activity (R30).
  const s: MachineState = { ...state, drive: { ...drive, lost: 0 }, idleSince: now };
  if (inGear(v)) return done(s, [{ kind: "position", reading: v, drive: drive.id }], CADENCE.driving);
  if (parked(v)) {
    // The reading is the drive's last position, written before the close (R39);
    // then the car counts as just come online with it (R38).
    return again({ ...enter(s, "online", now), drive: null }, [
      { kind: "position", reading: v, drive: drive.id },
      { kind: "closeDrive", driveId: drive.id, seenOverAt: null },
    ]);
  }
  // Some other shift value: the drive stays open and nothing is written.
  return done(s, [], CADENCE.driving);
}

/** R44, R45: a full reading while a session is open. */
function chargingReading(state: MachineState, v: VehicleData, ctx: StepContext): Step {
  const sessionId = state.chargeId!;
  const s: MachineState = { ...state, idleSince: ctx.now };
  if (charging(v)) {
    return done(
      s,
      [{ kind: "chargeSample", sessionId, reading: v }],
      chargingIntervalMs(v.charge_state?.charger_power),
    );
  }
  // Reset trailDueAt so trailCheck arms a fresh 5-minute window instead of
  // duplicating the parked position emitted below.
  return again({ ...enter(s, "online", ctx.now), chargeId: null, trailDueAt: null }, [
    { kind: "position", reading: v, drive: null },
    { kind: "chargeSample", sessionId, reading: v },
    { kind: "completeCharge", sessionId, seenOverAt: null },
  ]);
}

/** R46: a full reading while an install is open. */
function updatingReading(state: MachineState, v: VehicleData, at: number, ctx: StepContext): Step {
  const updateId = state.updateId!;
  const s: MachineState = { ...state, idleSince: ctx.now };
  const update = v.vehicle_state?.software_update;
  if (!update) return done(s, [], CADENCE.updatingNoBlock);
  if (update.status === "installing") return done(s, [], CADENCE.updating);
  const online = { ...enter(s, "online", ctx.now), updateId: null };
  if (update.status === "available") return again(online, [{ kind: "cancelUpdate", updateId }]);
  return again(online, [{ kind: "finishUpdate", updateId, version: v.vehicle_state?.car_version ?? null, at }]);
}

// ---- status reads ----

/** Whether a counted online read is still young enough to confirm a wake (R12, A4). */
function confirmable(state: MachineState, now: number): boolean {
  return state.onlineReads >= 1 && state.firstOnlineAt !== null && now - state.firstOnlineAt <= CONFIRM_WINDOW_MS;
}

/** Count one online status read: the next in a run within the window, or a new first (R12, A4). */
function countOnline(state: MachineState, now: number): MachineState {
  return confirmable(state, now)
    ? { ...state, onlineReads: state.onlineReads + 1 }
    : { ...state, onlineReads: 1, firstOnlineAt: now };
}

/**
 * A status read that failed (an error or a timeout) breaks a run of online
 * reads (R12 as amended, A4). The runtime calls this for every pass that
 * ended in a wait; for a car known awake the count does not matter.
 */
export function readFailed(state: MachineState): MachineState {
  return state.onlineReads === 0 && state.firstOnlineAt === null
    ? state
    : { ...state, onlineReads: 0, firstOnlineAt: null };
}

function statusStep(state: MachineState, status: "online" | "asleep" | "offline", ctx: StepContext): Step {
  const { now } = ctx;
  // R64: an asleep or offline read bounds both rest times; an online one leaves them.
  const s: MachineState =
    status === "online"
      ? state
      : { ...state, restDriveAt: now, restChargeAt: now, onlineReads: 0, firstOnlineAt: null };

  /** R60–R62: record the car asleep or offline from this read. */
  const record = (from: MachineState, effects: Effect[] = []): Step =>
    done(
      { ...enter(from, status as Phase, now), drive: null, chargeId: null, updateId: null },
      [...effects, { kind: "state", state: status as "asleep" | "offline", at: now }],
      CADENCE.recheck,
    );

  switch (s.phase) {
    case "unknown":
      if (status !== "online") return record(s);
      // Only a cold start of a car with a past counts reads here (R81); otherwise
      // the poller has already read in full after this read.
      return s.confirmWake ? done(countOnline(s, now), [], CADENCE.confirmWake) : done(s, [], CADENCE.recheck);

    case "asleep":
    case "offline":
      if (status === "online") return done(countOnline(s, now), [], CADENCE.confirmWake);
      if (status === s.phase) return done(s, [], CADENCE.steadyAsleep);
      return record(s);

    case "online":
      return status === "online" ? done(s, [], CADENCE.recheck) : record(s);

    case "falling_asleep":
      // A status read alone carries no data; the car stays left alone (R34).
      return status === "online" ? done(s, [], ctx.settings.suspend_min * 60_000) : record(s);

    case "driving": {
      const drive = s.drive!;
      if (status === "online") return done(s, [], CADENCE.recheck);
      if (status === "asleep") {
        // R42: closed at once, the read bounding its end.
        return record({ ...s, lostDrive: false }, [{ kind: "closeDrive", driveId: drive.id, seenOverAt: now }]);
      }
      // R40: unreachable. Every such check is activity.
      const lost = drive.lost + 1;
      const kept: MachineState = { ...s, drive: { ...drive, lost }, idleSince: now };
      if (lost < DRIVE_LOST_FAST_CHECKS) return done(kept, [], CADENCE.driveLostFast);
      const lastAt = s.last ? readingAt(s.last, now) : null;
      if (lastAt !== null && now - lastAt >= DRIVE_TIMEOUT_MS) {
        // R41: timed out. Closed with no end bound; the car is offline from here,
        // and the next reading still gets R43's range check.
        const closed = { kind: "closeDrive", driveId: drive.id, seenOverAt: null } as const;
        return done(
          { ...enter(kept, "offline", now), drive: null, lostDrive: true },
          [closed, { kind: "state", state: "offline", at: now }],
          CADENCE.recheck,
        );
      }
      return done(kept, [], CADENCE.driveLostSlow);
    }

    case "charging": {
      const sessionId = s.chargeId!;
      // R45: asleep completes the session; offline leaves it open and is not activity.
      if (status === "asleep") return record(s, [{ kind: "completeCharge", sessionId, seenOverAt: now }]);
      return done(s, [], CADENCE.recheck);
    }

    case "updating":
      // R46: nothing changes, but it is activity.
      return done({ ...s, idleSince: now }, [], CADENCE.recheck);
  }
}

// ---- manual commands (R50–R53) ----

export type SuspendAnswer =
  | { ok: false; reason: string }
  /** Accepted with nothing to do: already falling asleep, asleep or offline. */
  | { ok: true; changed: false }
  | { ok: true; changed: true; state: MachineState; effects: Effect[]; nextMs: number };

/**
 * R50: the car card's "Let it rest". Whether the make may sleep at all, and whether the car is
 * being logged, are the runtime's to check first.
 */
export function suspend(state: MachineState, settings: SleepSettings, now: number): SuspendAnswer {
  const label = labelOf(state);
  if (label === "falling_asleep" || label === "asleep" || label === "offline") return { ok: true, changed: false };
  if (label !== "online") return { ok: false, reason: `Cannot try to sleep while the car is ${label}` };
  if (!state.last) return { ok: false, reason: "No reading from the car yet" };
  const blocker = sleepBlocker(state.last, settings);
  if (blocker) return { ok: false, reason: blocker.message };
  return {
    ok: true,
    changed: true,
    // The idle clock is left as it was; the trail clock resets for leaving online.
    state: { ...state, phase: "falling_asleep", since: now, trailDueAt: null },
    effects: [{ kind: "position", reading: state.last, drive: null }],
    nextMs: settings.suspend_min * 60_000,
  };
}

/**
 * R51: the car card's "Keep reading it". From falling asleep: online, idle clock reset,
 * polled in 1 s. Otherwise nothing changes but the next poll, which the
 * runtime brings forward to at most `nextMs` from now.
 */
export function resume(state: MachineState, now: number): { state: MachineState; nextMs: number; changed: boolean } {
  if (state.phase !== "falling_asleep") return { state, nextMs: CADENCE.recheck, changed: false };
  return { state: { ...state, phase: "online", since: now, idleSince: now }, nextMs: CADENCE.resumed, changed: true };
}

/**
 * R13, R53: the owner's wake succeeded. A car recorded asleep or offline (or a
 * cold-started one still waiting for confirmation) counts it as its first
 * online status read; any other state is returned as it is.
 */
export function creditWake(state: MachineState, now: number): MachineState {
  const waiting =
    state.phase === "asleep" || state.phase === "offline" || (state.phase === "unknown" && state.confirmWake);
  return waiting ? { ...state, onlineReads: Math.max(state.onlineReads, 1), firstOnlineAt: now } : state;
}

// ---- what a pass may read (R11) ----

/**
 * The state a poller is shown so that it reads the car as one falling asleep:
 * a status read, then a full reading only if the car says online. Used while
 * the car's writes are failing, and on the first read after (M6 R47, B1, C1),
 * when the stored state may be out of date. Never stored.
 */
export function viewAsFallingAsleep(state: MachineState): MachineState {
  return {
    ...state,
    phase: "falling_asleep",
    onlineReads: 0,
    firstOnlineAt: null,
    drive: null,
    chargeId: null,
    updateId: null,
  };
}

export type ReadPolicy =
  /** Ask for the full reading directly; on "unavailable" fall back to a status read. */
  | "full"
  /** A status read first, and the full reading only if it said online, in the same pass. */
  | "status-then-full"
  /** A status read and nothing else. */
  | "status-only";

export function readPolicy(state: MachineState | null, now: number): ReadPolicy {
  if (!state) return "status-only";
  switch (state.phase) {
    case "online":
    case "driving":
    case "charging":
    case "updating":
      return "full";
    case "falling_asleep":
      return "status-then-full";
    case "unknown":
      return state.confirmWake && !confirmable(state, now) ? "status-only" : "status-then-full";
    case "asleep":
    case "offline":
      return confirmable(state, now) ? "status-then-full" : "status-only";
  }
}
