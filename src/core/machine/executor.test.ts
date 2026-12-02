import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { charging, driving, parked } from "../../../test/fixtures";
import { MachineRig } from "../../../test/machine-rig";
import { MAX_STEPS, handleEvent, type StepFunction } from "./executor";
import { STEP_BOUND_WAIT_MS } from "./rules";

/** The executor's ordering and checkpoint guarantees (clean-room-specs/M5 R66–R69, M6 R6). */

const T0 = 1_700_000_000_000;
const MIN = 60_000;
let rig: MachineRig;
let fetchSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => Promise.reject(new Error("offline"))) as never);
  rig = new MachineRig({ now: T0 });
});

afterEach(() => {
  rig.close();
  fetchSpy.mockRestore();
});

describe("handling one event completely", () => {
  it("R69: a reading that ends a drive, brings the car online and opens a session does all of it in one call", async () => {
    await rig.read(parked({ at: T0 }), T0);
    await rig.read(driving({ at: T0 + MIN, odometer: 1000 }), T0 + MIN);
    const handled = await rig.read(charging({ at: T0 + 2 * MIN, odometer: 1001, shiftState: "P" }), T0 + 2 * MIN);
    expect(handled.bounded).toBe(false);
    expect(rig.state.phase).toBe("charging");
    expect(rig.callsSince(0).filter((n) => n !== "startState" && n !== "updateCar")).toEqual([
      "openDrive",
      "closeDrive",
      "openChargingProcess",
    ]);
  });

  it("M6 E4: a step function that never settles stops at the bound, asking for the next poll in 15 s", async () => {
    let calls = 0;
    const restless: StepFunction = (state) => {
      calls++;
      return {
        state,
        effects: [{ kind: "position", reading: parked({ at: T0 + calls }), drive: null }],
        nextMs: 1,
        done: false,
      };
    };
    const handled = await handleEvent(
      rig.state,
      { kind: "reading", data: parked({ at: T0 }) },
      { now: T0, settings: rig.settings },
      rig.sink(),
      restless,
    );
    expect(calls).toBe(MAX_STEPS);
    expect(handled).toMatchObject({ bounded: true, nextMs: STEP_BOUND_WAIT_MS, stale: false });
    // What was produced before the bound stays produced.
    expect(rig.buffer).toHaveLength(MAX_STEPS);
  });

  it("R68: the state is stored after each step and right after a row is created, so a later failure cannot duplicate it", async () => {
    await rig.read(parked({ at: T0 }), T0);
    rig.failNext = "updateCar";
    // An asleep car whose reading opens a drive: the R36 step fails half-way.
    await rig.status("asleep", T0 + MIN);
    rig.state = { ...rig.state, onlineReads: 1 };
    await expect(rig.read(driving({ at: T0 + 2 * MIN }), T0 + 2 * MIN)).rejects.toThrow();
    expect(rig.state.phase).toBe("asleep");
    expect(rig.db.count("drives")).toBe(0);

    // The retry from the stored state opens one drive; its id is stored the moment it exists.
    await rig.read(driving({ at: T0 + 2 * MIN }), T0 + 2 * MIN);
    expect(rig.db.count("drives")).toBe(1);
    const afterOpen = rig.checkpoints.find((s) => s.drive && s.drive.id > 0);
    expect(afterOpen?.drive?.id).toBe(rig.state.drive!.id);
  });

  /** E74's situation: a drive timed out offline; the car comes back parked, 22 miles up. */
  async function timedOutDrive(): Promise<void> {
    await rig.read(parked({ at: T0, idealRange: 180 }), T0);
    await rig.read(driving({ at: T0 + MIN, odometer: 1000, idealRange: 180 }), T0 + MIN);
    await rig.read(driving({ at: T0 + 2 * MIN, odometer: 1005, idealRange: 180 }), T0 + 2 * MIN);
    for (let i = 1; i <= 17; i++) await rig.status("offline", T0 + 2 * MIN + i * 5_000);
    await rig.status("offline", T0 + 20 * MIN);
    expect(rig.state.phase).toBe("offline");
    rig.state = { ...rig.state, onlineReads: 1, firstOnlineAt: T0 + 52 * MIN };
  }
  const back = () => parked({ at: T0 + 52 * MIN, odometer: 1008, idealRange: 202 });

  it("review H1: pricing that fails after a session nobody saw is written does not write it twice", async () => {
    await timedOutDrive();
    rig.failSql = /cp\.cost_max_cents/;
    await rig.read(back(), T0 + 52 * MIN).catch(() => {});
    await rig.read(parked({ at: T0 + 53 * MIN, odometer: 1008, idealRange: 202 }), T0 + 53 * MIN);
    expect(rig.db.count("charging_processes", "reconstructed = 1")).toBe(1);
    expect(rig.state.phase).toBe("online");
  });

  it("review H1: pricing that fails while completing a session leaves the car out of the session", async () => {
    await rig.read(parked({ at: T0 }), T0);
    await rig.read(charging({ at: T0 + MIN }), T0 + MIN);
    rig.failSql = /cp\.cost_max_cents/;
    await rig.read(parked({ at: T0 + 2 * MIN, chargingState: "Complete" }), T0 + 2 * MIN).catch(() => {});
    expect(rig.state.phase).toBe("online");
    await rig.read(charging({ at: T0 + 3 * MIN, chargingState: "Stopped" }), T0 + 3 * MIN);
    expect(rig.db.row("SELECT end_date_at FROM charging_processes")).toEqual({ end_date_at: T0 + 2 * MIN });
    expect(rig.db.count("charges")).toBe(2);
  });

  it("review H2: a write that fails after the session nobody saw leaves no state claiming the car online", async () => {
    await timedOutDrive();
    rig.failNext = "startState";
    await expect(rig.read(back(), T0 + 52 * MIN)).rejects.toThrow();
    expect(rig.state.phase).toBe("offline");
    // The retry comes online, with one reconstructed session.
    await rig.read(parked({ at: T0 + 53 * MIN, odometer: 1008, idealRange: 202 }), T0 + 53 * MIN);
    expect(rig.db.row("SELECT state FROM states WHERE end_date_at IS NULL")).toEqual({ state: "online" });
    expect(rig.db.count("charging_processes", "reconstructed = 1")).toBe(1);
  });

  it("review M1: a drive whose origin position fails to write leaves no drive behind; the retry opens one", async () => {
    // A parked position 2 km back, so the first drive reading gets an origin.
    await rig.read(parked({ at: T0, odometer: 1000 }), T0);
    await rig.flush();
    rig.failSql = /INSERT INTO positions/;
    await expect(rig.read(driving({ at: T0 + 5 * MIN, odometer: 1002, speed: 30 }), T0 + 5 * MIN)).rejects.toThrow();
    expect(rig.db.count("drives")).toBe(0);
    await rig.read(driving({ at: T0 + 5 * MIN + 3_000, odometer: 1002, speed: 30 }), T0 + 5 * MIN + 3_000);
    expect(rig.db.count("drives")).toBe(1);
  });

  it("review H2: a step that would write after creating a row is refused before it writes anything", async () => {
    const careless: StepFunction = (state) => ({
      state,
      effects: [
        { kind: "openUpdate", at: T0 },
        { kind: "state", state: "online", at: T0 },
      ],
      nextMs: 1,
      done: true,
    });
    await expect(
      handleEvent(
        rig.state,
        { kind: "status", status: "online" },
        { now: T0, settings: rig.settings },
        rig.sink(),
        careless,
      ),
    ).rejects.toThrow(/after creating a row/);
    expect(rig.db.count("updates")).toBe(0);
  });
});
