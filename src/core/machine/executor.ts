import type { BufferedPosition } from "../bufferedPosition";
import { createCharge, createPosition, identify } from "../tesla/payload";
import type { Repo } from "../../db/repo";
import { step as machineStep, type Effect, type MachineEvent, type Step, type StepContext } from "./machine";
import { STEP_BOUND_WAIT_MS } from "./rules";
import type { MachineState } from "./state";

/**
 * Carries out what the state machine decides (clean-room-specs/M5 R66–R70):
 * the writes go through the write layer (M7, `Repo`), positions wait in the
 * caller's store, and the machine's state is handed back for storing only
 * once the writes it depends on have succeeded. The live runtime and the
 * import's replay both use it; they differ in the `ExecutorSink` they give.
 */

/** The writes the executor needs from the write layer: `Repo` and its import subclass. */
export type MachineRepo = Pick<
  Repo,
  | "startState"
  | "updateCar"
  | "openDrive"
  | "closeDrive"
  | "openChargingProcess"
  | "insertCharges"
  | "completeChargingProcess"
  | "synthesizeChargingProcess"
  | "openUpdate"
  | "finishUpdate"
  | "cancelUpdate"
>;

/** What the replay's counters are told about each write (M5 Callers). */
export type WriteReport =
  | { kind: "state"; state: "online" | "asleep" | "offline" }
  | { kind: "driveClosed"; deleted: boolean; distance: number | null }
  /** A session opened: its position and its first sample were written with it. */
  | { kind: "chargeOpened" }
  | { kind: "chargeSample" }
  | { kind: "chargeCompleted"; energyAdded: number | null; positionWritten: boolean }
  /** A session nobody saw: one position and `samples` samples. */
  | { kind: "chargeReconstructed"; samples: number };

export interface ExecutorSink {
  repo: MachineRepo;
  /**
   * Live logging hands the write layer the span bounds (R64) and a drive's
   * first reading (R37); replay hands neither, because an export's silences are
   * gaps, not readings (R70).
   */
  live: boolean;
  /** Keep a position until the next flush (the actor's buffer live, memory in replay). */
  bufferPosition(row: BufferedPosition): Promise<void>;
  /** Write every kept position now. */
  flushPositions(): Promise<void>;
  /** Store the machine's state: every write it depends on has succeeded. */
  checkpoint(state: MachineState): Promise<void>;
  /** Close what a previous state left open and the car is not doing (R81). Live only. */
  closeLeftovers?(doing: { driving: boolean; charging: boolean; updating: boolean }): Promise<void>;
  /** Told of every write and its result (replay counters). */
  report?(write: WriteReport): void;
}

export interface Handled {
  state: MachineState;
  /** When the machine wants the next poll, from now. */
  nextMs: number;
  /** The reading was ignored as older than the last (R65). */
  stale: boolean;
  /** The step bound was reached (R69, M6 R6): handling stopped part way. */
  bounded: boolean;
}

/**
 * The most steps one event may take. A real reading needs at most three (an
 * unreachable drive closes, the car comes online, a session opens); this is a
 * safety net against a loop, and no real reading reaches it.
 */
export const MAX_STEPS = 6;

/** The machine's step, replaceable so a test can contrive one that never settles. */
export type StepFunction = (state: MachineState, event: MachineEvent, ctx: StepContext) => Step;

/**
 * Handle one event completely: every step it takes, every write each step
 * asks for, the state stored after each. If a write throws, the error
 * propagates and the stored state is the last one whose writes all succeeded.
 */
export async function handleEvent(
  state: MachineState,
  event: MachineEvent,
  ctx: StepContext,
  sink: ExecutorSink,
  stepFn: StepFunction = machineStep,
  /**
   * False: the last step's state is returned, not stored, for a caller that
   * stores it itself once its own follow-ups are done (the live runtime, to
   * keep a poll to one write of its record). Every earlier step, and every
   * row created, is still stored at once.
   */
  storeLastStep = true,
): Promise<Handled> {
  let current = state;
  for (let i = 0; i < MAX_STEPS; i++) {
    const next = stepFn(current, event, ctx);
    if (next.stale) return { state: current, nextMs: next.nextMs, stale: true, bounded: false };
    current = await applyEffects(next.state, next.effects, sink);
    if (!next.done || storeLastStep) await sink.checkpoint(current);
    if (next.done) return { state: current, nextMs: next.nextMs, stale: false, bounded: false };
  }
  return { state: current, nextMs: STEP_BOUND_WAIT_MS, stale: false, bounded: true };
}

/**
 * Carry out one step's writes in order, and return the step's state with the
 * ids of the rows it opened filled in. Every write other than a position first
 * empties the position store (R66, R67), so a close, a completion or a states
 * row always sees the positions produced before it. After each write that
 * creates a row the state is stored at once, so a later failure cannot make a
 * retry create it a second time (R68).
 */
export async function applyEffects(state: MachineState, effects: Effect[], sink: ExecutorSink): Promise<MachineState> {
  let current = state;
  const { repo, live } = sink;
  // A write that creates a row stores the step's state at once (R68), which is
  // only true to the database if nothing but positions of it follows.
  const creating = new Set<Effect["kind"]>(["openDrive", "openCharge", "openUpdate", "reconstructCharge"]);
  const firstCreating = effects.findIndex((e) => creating.has(e.kind));
  if (
    firstCreating >= 0 &&
    effects.slice(firstCreating + 1).some((e) => e.kind !== "position" && !creating.has(e.kind))
  ) {
    throw new Error(`a step writes after creating a row (${effects.map((e) => e.kind).join(", ")})`);
  }
  for (const effect of effects) {
    if (effect.kind !== "position") await sink.flushPositions();
    switch (effect.kind) {
      case "position": {
        const driveId = effect.drive === "opened" ? (current.drive?.id ?? null) : effect.drive;
        await sink.bufferPosition({ driveId, attrs: createPosition(effect.reading) });
        break;
      }
      case "state":
        await repo.startState(effect.state, effect.at);
        sink.report?.({ kind: "state", state: effect.state });
        break;
      case "identity":
        await repo.updateCar(identify(effect.reading));
        break;
      case "openDrive": {
        const id = live
          ? await repo.openDrive(effect.at, createPosition(effect.first), effect.restAt)
          : await repo.openDrive(effect.at);
        current = { ...current, drive: { id, lost: current.drive?.lost ?? 0 } };
        await sink.checkpoint(current);
        break;
      }
      case "closeDrive": {
        const seenOverAt = live ? (effect.seenOverAt ?? undefined) : undefined;
        const closed = await repo.closeDrive(effect.driveId, seenOverAt);
        sink.report?.({ kind: "driveClosed", deleted: closed.deleted, distance: closed.distance });
        break;
      }
      case "openCharge": {
        const id = await repo.openChargingProcess(
          effect.at,
          createPosition(effect.reading),
          live ? effect.restAt : null,
          createCharge(effect.reading),
        );
        current = { ...current, chargeId: id };
        await sink.checkpoint(current);
        sink.report?.({ kind: "chargeOpened" });
        break;
      }
      case "chargeSample":
        await repo.insertCharges(effect.sessionId, [createCharge(effect.reading)]);
        sink.report?.({ kind: "chargeSample" });
        break;
      case "completeCharge": {
        const seenOverAt = live ? (effect.seenOverAt ?? undefined) : undefined;
        const completed = effect.reading
          ? await repo.completeChargingProcess(effect.sessionId, seenOverAt, true, {
              position: createPosition(effect.reading),
              charge: createCharge(effect.reading),
            })
          : await repo.completeChargingProcess(effect.sessionId, seenOverAt);
        if (effect.reading) sink.report?.({ kind: "chargeSample" });
        sink.report?.({
          kind: "chargeCompleted",
          energyAdded: completed.energyAdded,
          positionWritten: completed.positionWritten === true,
        });
        break;
      }
      case "reconstructCharge":
        await repo.synthesizeChargingProcess(
          createPosition(effect.before),
          [createCharge(effect.before), createCharge(effect.after)],
          effect.at,
        );
        await sink.checkpoint(current);
        sink.report?.({ kind: "chargeReconstructed", samples: 2 });
        break;
      case "openUpdate": {
        const id = await repo.openUpdate(effect.at);
        current = { ...current, updateId: id };
        await sink.checkpoint(current);
        break;
      }
      case "finishUpdate":
        await repo.finishUpdate(effect.updateId, effect.version, effect.at);
        break;
      case "cancelUpdate":
        await repo.cancelUpdate(effect.updateId);
        break;
      case "leftovers":
        await sink.closeLeftovers?.({
          driving: effect.driving,
          charging: effect.charging,
          updating: effect.updating,
        });
        break;
    }
  }
  return current;
}
