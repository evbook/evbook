import type { BufferedPosition } from "../bufferedPosition";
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
  /** The state machine's own state; null before the first snapshot. */
  fsm: unknown;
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

  let machine: unknown = options.resume?.fsm ?? null;
  let buffer: BufferedPosition[] = [];
  /** When the state machine asked for the next reading — see the note at the top. */
  let nextDueAt = options.resume?.nextDueAt ?? 0;

  async function flush(): Promise<void> {
    if (buffer.length === 0) return;
    const rows = buffer;
    buffer = [];
    await sink.insertPositions(rows);
    counters.positions += rows.length;
  }

  /**
   * Hand one reading to the state machine at data time `now`, under
   * `options.settings`; write what it decides through `sink`, positions into
   * `buffer` (written `options.batchSize` at a time, 200 by default); count the
   * writes in `counters`; move `machine` on. Returns when the state machine next
   * wants a reading.
   */
  async function dispatch(_reading: VehicleData, _now: number): Promise<number> {
    throw new Error("clean-room: not implemented");
  }

  /** Replay "the vendor could not reach the car" at `now`, as `options.gapState` (default asleep). */
  async function dispatchUnreachable(_now: number): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /** The state machine's state for a car first seen at `at`. */
  function coldStart(_at: number): unknown {
    throw new Error("clean-room: not implemented");
  }

  /** The reading the state machine last took, or null. */
  function lastReading(): VehicleData | null {
    throw new Error("clean-room: not implemented");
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
    return { fsm: machine, counters, nextDueAt };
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
