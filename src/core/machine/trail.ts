import type { MachineState } from "./state";

/**
 * The location trail (clean-room-specs/M6 R9–R12), shared by the live runtime
 * and the import's replay: while the car is online or charging, a position
 * with no drive at most once every five minutes, from the latest full reading.
 */

export const TRAIL_INTERVAL_MS = 5 * 60_000;

/**
 * After an applied (not stale) full reading, with the state that reading left
 * the car in: whether to write a trail position from it, and the state with
 * the trail's clock moved on. The first reading of an online or charging
 * stretch only starts the clock (R10); any other state clears it (R11).
 */
export function trailCheck(state: MachineState, now: number): { state: MachineState; write: boolean } {
  if (state.phase !== "online" && state.phase !== "charging") {
    return { state: state.trailDueAt === null ? state : { ...state, trailDueAt: null }, write: false };
  }
  if (state.trailDueAt === null) return { state: { ...state, trailDueAt: now + TRAIL_INTERVAL_MS }, write: false };
  if (now < state.trailDueAt) return { state, write: false };
  return { state: { ...state, trailDueAt: now + TRAIL_INTERVAL_MS }, write: true };
}

/**
 * After a status read, with the state it left the car in: the trail's clock
 * cleared if the car is no longer online or charging (R11), so the reading
 * that brings it back starts a fresh stretch instead of writing an overdue
 * trail position beside its own.
 */
export function trailAfterStatus(state: MachineState): MachineState {
  return state.phase !== "online" && state.phase !== "charging" && state.trailDueAt !== null
    ? { ...state, trailDueAt: null }
    : state;
}
