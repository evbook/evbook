import {
  PENDING_ID,
  quietReadings,
  resolvePendingId,
  type Decision,
  type Effect,
  type FsmData,
  type FsmEvent,
} from "./fsm";
import { snapshotDate, type PositionAttrs } from "./tesla/payload";
import type { Repo } from "../db/repo";

/**
 * Applying the state machine's decisions: the one place its effects become rows.
 *
 * Two loops feed `core/fsm.ts`: the vehicle actor, with live polls, and an
 * import's replay, with snapshots from an export. They used to carry an effect
 * switch each, and the two drifted: replay opened a charge and wrote its first
 * sample in two steps after live had made that one batch, and took a payload
 * the reducer had discarded as stale for the newest reading. Now both call
 * `applyDecision`, and what they are meant to do differently is a field of
 * their `WritePolicy`, said where it is decided rather than found by diffing.
 */

/** The writes a decision can make. `Repo` and the import's `ImportRepo` both are one. */
export type EffectSink = Pick<
  Repo,
  | "startState"
  | "updateCar"
  | "openDrive"
  | "closeDrive"
  | "openChargingProcess"
  | "insertCharges"
  | "completeChargingProcess"
  | "openUpdate"
  | "finishUpdate"
  | "cancelUpdate"
  | "synthesizeChargingProcess"
>;

export interface BufferedPosition {
  driveId: number | null;
  attrs: PositionAttrs;
}

/** What one executor does that the other does not. */
export interface WritePolicy {
  /**
   * Hand the repo what polling could not see: a drive's first sample and the
   * last quiet reading, from which it reconstructs where the drive began, and
   * the reading that showed a drive or charge over, which bounds its end.
   *
   * Live only. An export is dense where the car was reachable and silent where
   * it was not, and replay turns that silence into the probes the logger would
   * have seen a second after the last sample, so a span drawn from them would
   * claim a precision the export does not have.
   */
  spans: boolean;
  /**
   * Takes a position the decision wants written. Both executors batch them —
   * live in the actor's storage, so a 2.5 s drive loop does not write to D1 on
   * every tick; replay in memory, by the hundred.
   */
  position(row: BufferedPosition): Promise<void>;
  /** Writes the positions taken so far. Called before any other effect, so it sees them. */
  flush(): Promise<void>;
  /** The reducer's own log lines. Replay drops them: its report says what happened. */
  log(message: string): void;
  /** Told what each write returned, for an import's counters. */
  written?(effect: Effect, result: unknown): void;
}

/** What applying a decision left: the reducer's next data, and the row it opened, if any. */
export interface Applied {
  next: FsmData;
  openedId: number | null;
}

/**
 * Writes `decision`'s effects in order and works out the data the reducer
 * carries into its next call.
 *
 * `now` is the executor's clock: the wall clock live, the snapshot's own time
 * in a replay.
 */
export async function applyDecision(
  sink: EffectSink,
  policy: WritePolicy,
  current: FsmData,
  decision: Decision,
  event: FsmEvent | null,
  now: number,
): Promise<Applied> {
  const openedId = await executeEffects(sink, policy, decision.effects, current, now);
  return { next: nextData(current, decision, event, now, openedId), openedId };
}

async function executeEffects(
  sink: EffectSink,
  policy: WritePolicy,
  effects: Effect[],
  current: FsmData,
  now: number,
): Promise<number | null> {
  let openedId: number | null = null;
  const done = (effect: Effect, result: unknown) => policy.written?.(effect, result);

  for (let i = 0; i < effects.length; i++) {
    const effect = effects[i]!;
    if (effect.type === "insert_position") {
      const driveId = effect.driveId === PENDING_ID ? openedId : effect.driveId;
      await policy.position({ driveId, attrs: effect.attrs });
      continue;
    }

    // Any other effect must observe a consistent set of rows.
    await policy.flush();

    switch (effect.type) {
      case "start_state":
        done(effect, await sink.startState(effect.state, effect.at));
        break;
      case "update_car":
        done(effect, await sink.updateCar(effect.attrs));
        break;
      case "open_drive":
        openedId = policy.spans
          ? await sink.openDrive(effect.at, effect.attrs, effect.quietAt)
          : await sink.openDrive(effect.at);
        done(effect, openedId);
        break;
      case "close_drive":
        done(effect, await sink.closeDrive(effect.driveId, policy.spans ? effect.seenAt : undefined));
        break;
      case "open_charging_process": {
        // The session's first sample goes in with it, in one batch: a sample
        // that failed on its own would leave a session the next poll opens
        // again (Repo.openChargingProcess).
        const following = effects[i + 1];
        const first = following?.type === "insert_charge" && following.cprocId === PENDING_ID ? following : undefined;
        openedId = await sink.openChargingProcess(
          effect.at,
          effect.position,
          policy.spans ? effect.quietAt : null,
          first?.attrs,
        );
        done(effect, openedId);
        if (first) {
          done(first, undefined);
          i++;
        }
        break;
      }
      case "insert_charge": {
        const cprocId = effect.cprocId === PENDING_ID ? openedId : effect.cprocId;
        if (cprocId !== null) done(effect, await sink.insertCharges(cprocId, [effect.attrs]));
        break;
      }
      case "complete_charging_process":
        done(effect, await sink.completeChargingProcess(effect.cprocId, policy.spans ? effect.seenAt : undefined));
        break;
      case "open_update":
        openedId = await sink.openUpdate(effect.at);
        done(effect, openedId);
        break;
      case "finish_update":
        done(effect, await sink.finishUpdate(effect.updateId, effect.version, effect.at));
        break;
      case "cancel_update":
        done(effect, await sink.cancelUpdate(effect.updateId));
        break;
      case "synthesize_charging_process": {
        const at = current.lastResponse ? snapshotDate(current.lastResponse) : now;
        done(effect, await sink.synthesizeChargingProcess(effect.position, effect.charges, at));
        break;
      }
      case "log":
        policy.log(effect.message);
        break;
    }
  }

  return openedId;
}

/**
 * The data the reducer carries into its next call. A payload it discarded as
 * stale is not a reading: nothing is learnt from it, so the last response, the
 * quiet readings and the probe streak stay what they were.
 */
function nextData(
  current: FsmData,
  decision: Decision,
  event: FsmEvent | null,
  now: number,
  openedId: number | null,
): FsmData {
  const seen = decision.discarded ? null : event;
  return {
    state: openedId !== null ? resolvePendingId(decision.next, openedId) : decision.next,
    lastUsedAt: decision.resetLastUsed ? now : current.lastUsedAt,
    lastStateChangeAt: decision.stateChanged ? now : current.lastStateChangeAt,
    lastResponse: seen?.type === "vehicle_data" ? seen.data : current.lastResponse,
    onlineProbeStreak: probeStreak(current, seen),
    ...quietReadings(current, seen, now),
  };
}

/** Consecutive "online" probes while asleep or offline: the fake-wake guard's count. */
function probeStreak(current: FsmData, event: FsmEvent | null): number {
  if (!event) return current.onlineProbeStreak;
  if (event.type === "vehicle_data") return 0;
  if (event.type === "probe") return event.state === "online" ? current.onlineProbeStreak + 1 : 0;
  return current.onlineProbeStreak;
}
