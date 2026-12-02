import { describe, expect, it } from "bun:test";
import { parked } from "../../../test/fixtures";
import { MACHINE_STATE_KEY, freshState, isAwake, labelOf, parseMachineState, situationOf } from "./state";

/** The stored state's format (clean-room-specs/M5 R80–R82). */

describe("stored state", () => {
  it("R80: lives under a new, versioned key, never `fsm`", () => {
    expect(MACHINE_STATE_KEY).not.toBe("fsm");
    expect(freshState(1).version).toBe(1);
  });

  it("R82: survives a JSON round trip, a reading and open rows included", () => {
    const state = {
      ...freshState(1_000, { confirmWake: true, leftovers: true }),
      phase: "driving" as const,
      drive: { id: 7, lost: 3 },
      last: parked({ at: 2_000 }),
      restDriveAt: 900,
      trailDueAt: 5_000,
    };
    expect(parseMachineState(JSON.parse(JSON.stringify(state)))).toEqual(state);
  });

  it("R80: another version, or anything that fails validation, is no state", () => {
    const good = freshState(1);
    expect(parseMachineState(undefined)).toBeNull();
    expect(parseMachineState({ ...good, version: 2 })).toBeNull();
    expect(parseMachineState({ state: "asleep", interval: 60 })).toBeNull();
    expect(parseMachineState({ ...good, phase: "dreaming" })).toBeNull();
    expect(parseMachineState({ ...good, since: "yesterday" })).toBeNull();
    expect(parseMachineState({ ...good, phase: "driving", drive: null })).toBeNull();
    expect(parseMachineState({ ...good, phase: "driving", drive: { id: 0, lost: 0 } })).toBeNull();
    expect(parseMachineState({ ...good, phase: "driving", drive: { id: -1, lost: 0 } })).toBeNull();
    expect(parseMachineState({ ...good, phase: "driving", drive: { id: 1, lost: -1 } })).toBeNull();
    expect(parseMachineState({ ...good, phase: "charging", chargeId: 0 })).toBeNull();
    expect(parseMachineState({ ...good, phase: "updating", updateId: 0 })).toBeNull();
    expect(parseMachineState({ ...good, last: { drive_state: "nope" } })).toBeNull();
    expect(parseMachineState(good)).toEqual(good);
  });

  it("R81: a fresh state is unknown, with label time and idle clock at its creation", () => {
    const state = freshState(42);
    expect(state).toMatchObject({ phase: "unknown", since: 42, idleSince: 42, onlineReads: 0, last: null });
    expect(labelOf(state)).toBe("unknown");
    expect(labelOf(null)).toBe("unknown");
    expect(isAwake(state)).toBe(false);
  });

  it("the coarse situation a poller backs off by", () => {
    const state = freshState(1);
    expect(situationOf({ ...state, phase: "driving", drive: { id: 1, lost: 0 } })).toBe("driving");
    expect(situationOf({ ...state, phase: "falling_asleep" })).toBe("other");
    expect(situationOf({ ...state, phase: "updating", updateId: 1 })).toBe("other");
    expect(situationOf(null)).toBe("other");
  });
});
