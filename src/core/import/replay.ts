import type { BufferedPosition } from "../bufferedPosition";
import { handleEvent, type ExecutorSink, type WriteReport } from "../machine/executor";
import { DRIVE_LOST_FAST_CHECKS, DRIVE_TIMEOUT_MS, readingAt, sleepSettings } from "../machine/rules";
import { freshState, parseMachineState, situationOf, type MachineState } from "../machine/state";
import { trailAfterStatus, trailCheck } from "../machine/trail";
import { createPosition } from "../tesla/payload";
import type { VehicleData } from "../tesla/wire";
import type { Repo } from "../../db/repo";
import type { ImportProgress, ImportSnapshot } from "./types";

/**
 * Replays reconstructed snapshots through the live state machine.
 *
 * This is the whole point of the import design: instead of guessing at drive and
 * charge boundaries, an imported history is fed to the state machine exactly as
 * the Durable Object feeds it live polls, and written through the same `Repo`.
 * Drive segmentation, the close rule, energy and cost derivations and efficiency
 * all behave identically to data the logger recorded itself.
 *
 * Two things replace the parts of reality an export cannot carry:
 *
 * - **Time is data time.** `now` is the snapshot's own timestamp, so the sleep
 *   and drive-timeout rules measure the car's clock rather than the wall clock.
 * - **Gaps mean sleep.** An export only has rows while the vendor could reach
 *   the car, so a gap longer than `sleepGapMin` is replayed as the probe result
 *   the logger would have seen: the car became unreachable.
 *
 * The state machine's own polling schedule is honoured as well, because it is
 * what paces the writes: a car left to fall asleep is not read for a while,
 * and feeding it a sample every ten seconds instead would store a position for
 * each one. A sample that changes something the state machine depends on — shift state,
 * charging state, a software update — is always dispatched, so no transition can
 * be thinned away.
 */

/** The writes the replay goes through: the same `Repo` live logging uses. */
type ReplaySink = Repo;

/** The shortest data gap replayed as the car going unreachable, minutes; also the default. */
const MIN_SLEEP_GAP_MIN = 15;

interface ReplayOptions {
  /** The car's `car_settings` row. */
  settings: unknown;
  /** A data gap at least this long is replayed as the car going unreachable. */
  sleepGapMin?: number;
  /** Which unreachable state a gap stands for. */
  gapState?: "asleep" | "offline";
  /** Positions per D1 write. */
  batchSize?: number;
  onProgress?: (progress: ImportProgress) => void;
  /** Snapshots between progress callbacks. */
  progressEvery?: number;
  signal?: AbortSignal;
  /** Continue a slice-by-slice import from where the last slice stopped. */
  resume?: ReplayState;
  /**
   * Checked after every snapshot; returning true ends the slice cleanly, with
   * writes flushed and the state safe to persist and resume from. This is how a
   * Worker import stays inside one invocation's budget.
   */
  stopAfter?: () => boolean;
}

/**
 * Everything needed to carry an import across invocations. Plain data, so a
 * Durable Object can store it between alarms — the reducer's own state already
 * survives that way for live logging.
 */
export interface ReplayState {
  /**
   * The state machine's own state (core/machine/state.ts, versioned); null
   * before the first snapshot. A carried state from before the machine's
   * rewrite has no such field, and one that fails validation is not used:
   * the import then continues from its cursor with a machine started cold at
   * the next snapshot (M5 R83).
   */
  machine: unknown;
  counters: ReplayCounters;
  /** When the state machine next wants a reading. */
  nextDueAt: number;
}

export interface ReplayResult {
  /** False when `stopAfter` ended the slice before the snapshots ran out. */
  done: boolean;
  state: ReplayState;
}

export interface ReplayCounters {
  snapshots: number;
  positions: number;
  drives: number;
  drivesDiscarded: number;
  chargingProcesses: number;
  charges: number;
  states: number;
  distanceKm: number;
  energyAddedKwh: number;
  firstAt: number | null;
  lastAt: number | null;
}

export async function replay(
  snapshots: AsyncIterable<ImportSnapshot>,
  sink: ReplaySink,
  options: ReplayOptions,
): Promise<ReplayResult> {
  const sleepGapMs = Math.max(options.sleepGapMin ?? MIN_SLEEP_GAP_MIN, MIN_SLEEP_GAP_MIN) * 60_000;
  const progressEvery = options.progressEvery ?? 5_000;

  const counters: ReplayCounters = options.resume
    ? { ...options.resume.counters }
    : {
        snapshots: 0,
        positions: 0,
        drives: 0,
        drivesDiscarded: 0,
        chargingProcesses: 0,
        charges: 0,
        states: 0,
        distanceKm: 0,
        energyAddedKwh: 0,
        firstAt: null,
        lastAt: null,
      };

  let machine: MachineState | null = parseMachineState(options.resume?.machine);
  let buffer: BufferedPosition[] = [];
  const settings = sleepSettings(options.settings);
  const batchSize = options.batchSize ?? 200;
  /** When the state machine asked for the next reading — see the note at the top. */
  let nextDueAt = options.resume?.nextDueAt ?? 0;

  async function flush(): Promise<void> {
    if (buffer.length === 0) return;
    const rows = buffer;
    buffer = [];
    // What was stored, not what was handed over: a duplicate is refused (F3).
    counters.positions += (await sink.writePositions(rows)).written;
  }

  /** The replay's writes: no span bounds and no first drive reading (M5 R70), positions in memory. */
  const executor: ExecutorSink = {
    repo: sink,
    live: false,
    bufferPosition: async (row) => {
      buffer.push(row);
      if (buffer.length >= batchSize) await flush();
    },
    flushPositions: flush,
    checkpoint: async (state) => {
      machine = state;
    },
    report: count,
  };

  /**
   * Hand one reading to the state machine at data time `now`, under
   * `options.settings`; write what it decides through `sink`, positions into
   * `buffer` (written `options.batchSize` at a time, 200 by default); count the
   * writes in `counters`; move `machine` on. Returns when the state machine next
   * wants a reading.
   */
  async function dispatch(reading: VehicleData, now: number): Promise<number> {
    const handled = await handleEvent(machine!, { kind: "reading", data: reading }, { now, settings }, executor);
    machine = handled.state;
    if (!handled.stale) {
      // The same location trail as live, in snapshot time (M6 R46).
      const trail = trailCheck(machine, now);
      if (trail.write) await executor.bufferPosition({ driveId: null, attrs: createPosition(machine.last ?? reading) });
      machine = trail.state;
    }
    return now + handled.nextMs;
  }

  /**
   * Replay "the vendor could not reach the car" at `now`, as `options.gapState`
   * (default asleep): status reads until the car is recorded in that state. An
   * install in progress, or a session read offline, is not ended by a status
   * read (M5 R45, R46), so the attempts are bounded and those stay open for the
   * next reading or the abandoned-session sweep.
   */
  async function dispatchUnreachable(now: number): Promise<void> {
    const status = options.gapState ?? "asleep";
    if (status === "offline" && machine?.phase === "driving") {
      // An offline gap during a drive closes it via R41 once the fast checks
      // and drive timeout elapse; advance directly past both.
      const lastAt = machine.last ? readingAt(machine.last, now) : now;
      const closeAt = Math.max(now, lastAt + DRIVE_TIMEOUT_MS);
      for (let i = 0; i < DRIVE_LOST_FAST_CHECKS && machine.phase === "driving"; i++) {
        const at = i === DRIVE_LOST_FAST_CHECKS - 1 ? closeAt : now;
        const handled = await handleEvent(machine, { kind: "status", status }, { now: at, settings }, executor);
        machine = trailAfterStatus(handled.state);
        nextDueAt = at + handled.nextMs;
      }
      return;
    }
    for (let attempt = 0; attempt < 3 && machine && situationOf(machine) !== status; attempt++) {
      const before = machine;
      const handled = await handleEvent(machine, { kind: "status", status }, { now, settings }, executor);
      machine = trailAfterStatus(handled.state);
      // The machine wants to look again soon: the next snapshot is read whatever the old cadence said.
      nextDueAt = now + handled.nextMs;
      if (machine.phase === before.phase) break;
    }
  }

  /** The state machine's state for a car first seen at `at`. */
  function coldStart(at: number): MachineState {
    // Never the live cold start's leftovers rule: while an import runs, the
    // car's open rows are left alone (M5 R81).
    return freshState(at);
  }

  /** The reading the state machine last took, or null. */
  function lastReading(): VehicleData | null {
    return machine?.last ?? null;
  }

  /** Counts every write the machine makes (M5 Callers). */
  function count(write: WriteReport): void {
    switch (write.kind) {
      case "state":
        counters.states++;
        break;
      case "driveClosed":
        if (write.deleted) counters.drivesDiscarded++;
        else {
          counters.drives++;
          counters.distanceKm += write.distance ?? 0;
        }
        break;
      case "chargeOpened":
        // Written with it: one position and the first sample.
        counters.chargingProcesses++;
        counters.charges++;
        counters.positions++;
        break;
      case "chargeSample":
        counters.charges++;
        break;
      case "chargeCompleted":
        if (write.positionWritten) counters.positions++;
        counters.energyAddedKwh += write.energyAdded ?? 0;
        break;
      case "chargeReconstructed":
        counters.chargingProcesses++;
        counters.charges += write.samples;
        counters.positions++;
        break;
    }
  }

  /** Does this sample carry something the state machine branches on? */
  function changesState(previous: VehicleData | null, next: VehicleData): boolean {
    return (
      previous === null ||
      previous.drive_state?.shift_state !== next.drive_state?.shift_state ||
      previous.charge_state?.charging_state !== next.charge_state?.charging_state ||
      previous.vehicle_state?.software_update?.status !== next.vehicle_state?.software_update?.status
    );
  }

  for await (const snapshot of snapshots) {
    options.signal?.throwIfAborted();

    if (machine === null) {
      machine = coldStart(snapshot.at);
      counters.firstAt ??= snapshot.at;
    } else if (counters.lastAt !== null && snapshot.at - counters.lastAt >= sleepGapMs) {
      // The vendor lost the car here — the car went to sleep or dropped off the
      // network. Either way an open drive or charge session ends.
      await dispatchUnreachable(counters.lastAt + 1_000);
    }

    if (snapshot.at >= nextDueAt || changesState(lastReading(), snapshot.data)) {
      nextDueAt = await dispatch(snapshot.data, snapshot.at);
    }

    counters.snapshots++;
    counters.lastAt = snapshot.at;
    if (options.onProgress && counters.snapshots % progressEvery === 0) {
      options.onProgress(progressOf(counters));
    }

    if (options.stopAfter?.()) {
      // Out of budget. Flushing here is what makes the state resumable: the
      // next slice starts from `counters.lastAt` with nothing in flight.
      await flush();
      options.onProgress?.(progressOf(counters));
      return { done: false, state: snapshotState() };
    }
  }

  if (machine !== null && counters.lastAt !== null) {
    // Close whatever the export ended in the middle of.
    await dispatchUnreachable(counters.lastAt + 1_000);
  }
  await flush();
  options.onProgress?.(progressOf(counters));

  counters.distanceKm = round(counters.distanceKm, 2);
  counters.energyAddedKwh = round(counters.energyAddedKwh, 2);
  return { done: true, state: snapshotState() };

  function snapshotState(): ReplayState {
    return { machine, counters, nextDueAt };
  }
}

function progressOf(counters: ReplayCounters): ImportProgress {
  return {
    snapshots: counters.snapshots,
    positions: counters.positions,
    drives: counters.drives,
    chargingProcesses: counters.chargingProcesses,
    charges: counters.charges,
    at: counters.lastAt ?? 0,
  };
}

function round(value: number, precision: number): number {
  const factor = 10 ** precision;
  return Math.round(value * factor) / factor;
}
