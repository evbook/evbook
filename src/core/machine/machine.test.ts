import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { charging, driving, parked, vehicleData } from "../../../test/fixtures";
import { MachineRig, type RigOptions } from "../../../test/machine-rig";
import { creditWake, readFailed, readPolicy, resume, suspend } from "./machine";
import { CADENCE, DEFAULT_SLEEP_SETTINGS } from "./rules";
import type { MachineState, Phase } from "./state";

/**
 * The car state machine against clean-room-specs/M5, through the real
 * executor and write layer on an in-memory database. Test names carry the
 * spec's edge-case ids.
 */

const T0 = 1_700_000_000_000;
const S = 1_000;
const MIN = 60_000;

let rig: MachineRig;
const rigs: MachineRig[] = [];
let fetchSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  // Closing a drive looks up addresses and elevations: best effort, and not this suite's subject.
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => Promise.reject(new Error("offline"))) as never);
});

afterEach(() => {
  for (const r of rigs.splice(0)) r.close();
  fetchSpy.mockRestore();
});

function newRig(options: RigOptions = {}): MachineRig {
  rig = new MachineRig({ now: T0, ...options });
  rigs.push(rig);
  return rig;
}

/** A rig whose car came online with a parked reading at `at` (and whose idle clock is `at`). */
async function onlineRig(at = T0, options: RigOptions = {}): Promise<MachineRig> {
  const r = newRig({ now: at, ...options });
  await r.read(parked({ at }), at);
  expect(r.state.phase).toBe("online");
  return r;
}

/** What the Tesla poller would do this pass (M5 R11): whether it reads in full after `answer`. */
function wouldReadFull(state: MachineState, answer: "online" | "asleep" | "offline", now: number): boolean {
  const policy = readPolicy(state, now);
  return policy === "full" || (policy === "status-then-full" && answer === "online");
}

/** One poller pass: a status read, then the full reading when allowed. Returns whether it read in full. */
async function pass(r: MachineRig, answer: "online" | "asleep" | "offline", at: number, reading = parked({ at })) {
  if (readPolicy(r.state, at) === "full") {
    await r.read(reading, at);
    return true;
  }
  if (wouldReadFull(r.state, answer, at)) {
    await r.read(reading, at);
    return true;
  }
  await r.status(answer, at);
  return false;
}

const openState = () =>
  rig.db.row<{ state: string; start_date_at: number }>(
    "SELECT state, start_date_at FROM states WHERE end_date_at IS NULL",
  );

describe("waking and status reads (the battery gate)", () => {
  it("E1: a fresh state read asleep opens an asleep row at the read's time, re-checked within 10 s", async () => {
    const r = newRig({ confirmWake: true });
    const handled = await r.status("asleep", T0 + 5 * S);
    expect(r.state.phase).toBe("asleep");
    expect(openState()).toEqual({ state: "asleep", start_date_at: T0 + 5 * S });
    expect(handled.nextMs).toBeLessThanOrEqual(10 * S);
    expect(r.state.last).toBeNull();
  });

  it("E6: steady asleep reads write nothing and wait 60 s", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    const before = r.writes.length;
    const handled = await r.status("asleep", T0 + MIN);
    expect(r.state.phase).toBe("asleep");
    expect(r.writes.length).toBe(before);
    expect(handled.nextMs).toBe(60 * S);
  });

  it("E3: one online read of an asleep car changes nothing, and the next read is 15 s away", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    const before = r.writes.length;
    expect(await pass(r, "online", T0 + MIN)).toBe(false);
    expect(r.state.phase).toBe("asleep");
    expect(r.writes.length).toBe(before);
    expect((await r.status("online", T0 + MIN)).nextMs).toBe(15 * S);
  });

  it("E5: online, asleep, online never leads to a full read", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    const fulls = [
      await pass(r, "online", T0 + 60 * S),
      await pass(r, "asleep", T0 + 75 * S),
      await pass(r, "online", T0 + 135 * S),
    ];
    expect(fulls).toEqual([false, false, false]);
    expect(r.state.phase).toBe("asleep");
  });

  it("E4: two consecutive online reads: the second pass reads in full and the car is online", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    expect(await pass(r, "online", T0 + MIN)).toBe(false);
    expect(await pass(r, "online", T0 + MIN + 15 * S)).toBe(true);
    expect(r.state.phase).toBe("online");
  });

  it("E11: a car asleep, offline, unknown or falling asleep is never read in full without a status read first", () => {
    const r = newRig();
    for (const phase of ["asleep", "offline", "unknown", "falling_asleep"] as Phase[]) {
      for (const onlineReads of [0, 1, 2]) {
        for (const confirmWake of [false, true]) {
          const state = { ...r.state, phase, onlineReads, confirmWake };
          for (const firstOnlineAt of [null, T0]) {
            const s = { ...state, firstOnlineAt };
            expect(readPolicy(s, T0 + 1)).not.toBe("full");
            expect(wouldReadFull(s, "asleep", T0 + 1)).toBe(false);
            expect(wouldReadFull(s, "offline", T0 + 1)).toBe(false);
          }
        }
      }
      // Asleep and offline also need R12's second read.
      if (phase === "asleep" || phase === "offline") {
        expect(readPolicy({ ...r.state, phase, onlineReads: 0 }, T0)).toBe("status-only");
      }
    }
  });

  it("A4: a second online read confirms only within 30 s of the first; later it is a new first", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    await r.status("online", T0 + MIN);
    expect(readPolicy(r.state, T0 + MIN + 30 * S)).toBe("status-then-full");
    expect(readPolicy(r.state, T0 + MIN + 31 * S)).toBe("status-only");
    await r.status("online", T0 + 2 * MIN);
    expect(r.state).toMatchObject({ onlineReads: 1, firstOnlineAt: T0 + 2 * MIN });
  });

  it("A4: a failed status read resets the count", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    await r.status("online", T0 + MIN);
    const reset = readFailed(r.state);
    expect(reset).toMatchObject({ onlineReads: 0, firstOnlineAt: null });
    expect(readPolicy(reset, T0 + MIN + 5 * S)).toBe("status-only");
    expect(readFailed(reset)).toBe(reset);
  });

  it("E8: after a wake, one online read leads to a full read and the car is online", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    r.state = creditWake(r.state, T0 + MIN - S);
    expect(await pass(r, "online", T0 + MIN)).toBe(true);
    expect(r.state.phase).toBe("online");
    // Nothing to credit for a car already awake (R53).
    expect(creditWake(r.state, r.state.since)).toBe(r.state);
  });

  it("E9: a full reading for an asleep car brings it online with the R36 writes and resets the idle clock", async () => {
    const r = newRig({ now: T0 });
    await r.status("asleep", T0);
    const from = r.writes.length;
    await r.read(parked({ at: T0 + 2 * 3_600_000 }), T0 + 2 * 3_600_000);
    expect(r.callsSince(from)).toEqual(["startState", "updateCar"]);
    await r.flush();
    expect(r.state.phase).toBe("online");
    expect(r.state.idleSince).toBe(T0 + 2 * 3_600_000);
    expect(openState()).toEqual({ state: "online", start_date_at: T0 + 2 * 3_600_000 });
    expect(r.db.count("positions")).toBe(1);
  });

  it("E7: asleep then offline closes the asleep row and opens an offline one", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    const handled = await r.status("offline", T0 + MIN);
    expect(r.state.phase).toBe("offline");
    expect(handled.nextMs).toBeLessThanOrEqual(10 * S);
    expect(r.db.rows("SELECT state, end_date_at FROM states ORDER BY start_date_at")).toEqual([
      { state: "asleep", end_date_at: T0 + MIN },
      { state: "offline", end_date_at: null },
    ]);
  });

  it("E10: an online car whose full read fell back to an asleep status read is recorded asleep, touching no drive or session", async () => {
    const r = await onlineRig();
    const from = r.writes.length;
    await r.status("asleep", T0 + MIN);
    expect(r.state.phase).toBe("asleep");
    expect(openState()?.state).toBe("asleep");
    expect(r.callsSince(from)).toEqual(["startState"]);
  });
});

describe("sleep", () => {
  it("E35: exactly 15 min idle and parked: falling asleep, one parked position, left alone 21 min", async () => {
    const r = await onlineRig();
    await r.flush();
    const handled = await r.read(parked({ at: T0 + 15 * MIN }), T0 + 15 * MIN);
    expect(r.state.phase).toBe("falling_asleep");
    expect(r.buffer).toHaveLength(1);
    expect(r.buffer[0]).toMatchObject({ driveId: null });
    expect(handled.nextMs).toBe(21 * MIN);
  });

  it("E34: 9 min idle stays online, writes nothing, and reads again in 15 s", async () => {
    const r = await onlineRig();
    await r.flush();
    const from = r.writes.length;
    const handled = await r.read(parked({ at: T0 + 9 * MIN }), T0 + 9 * MIN);
    expect(r.state.phase).toBe("online");
    expect(r.writes.length).toBe(from);
    expect(r.buffer).toHaveLength(0);
    expect(handled.nextMs).toBe(15 * S);
  });

  it("E38: each blocker alone keeps a 25-min-idle car online, on its cadence", async () => {
    const cases: [string, Parameters<typeof parked>[0], number][] = [
      ["power", { power: 0.5 }, 15 * S],
      ["trunk", { trunkOpen: true }, 15 * S],
      ["door", { doorOpen: true }, 15 * S],
      ["person", { isUserPresent: true }, 15 * S],
      ["dog mode", { climateKeeperMode: "dog" }, 30 * S],
      ["preconditioning", { isPreconditioning: true }, 30 * S],
      ["sentry", { sentryMode: true }, 30 * S],
    ];
    for (const [name, overrides, cadence] of cases) {
      const r = await onlineRig();
      const handled = await r.read(parked({ at: T0 + 25 * MIN, ...overrides }), T0 + 25 * MIN);
      expect([name, r.state.phase, handled.nextMs]).toEqual([name, "online", cadence]);
      r.close();
    }
  });

  it("E39: unlocked blocks only with req_not_unlocked, and does not reset the idle clock", async () => {
    const free = await onlineRig();
    await free.read(parked({ at: T0 + 25 * MIN, locked: false }), T0 + 25 * MIN);
    expect(free.state.phase).toBe("falling_asleep");
    free.close();

    const r = await onlineRig(T0, { settings: { req_not_unlocked: true } });
    await r.read(parked({ at: T0 + 20 * MIN, locked: false }), T0 + 20 * MIN);
    expect(r.state.phase).toBe("online");
    await r.read(parked({ at: T0 + 25 * MIN, locked: false }), T0 + 25 * MIN);
    expect(r.state.phase).toBe("online");
    expect(r.state.idleSince).toBe(T0);
    // Locked after 25 min idle: the next reading falls asleep.
    await r.read(parked({ at: T0 + 25 * MIN + 15 * S, locked: true }), T0 + 25 * MIN + 15 * S);
    expect(r.state.phase).toBe("falling_asleep");
  });

  it("E36: falling asleep at 40 min idle, still awake and parked: stays, label time unchanged, one more position, 21 min", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 19 * MIN }), T0 + 19 * MIN);
    expect(r.state.phase).toBe("falling_asleep");
    const since = r.state.since;
    await r.flush();
    const handled = await r.read(parked({ at: T0 + 40 * MIN }), T0 + 40 * MIN);
    expect(r.state.phase).toBe("falling_asleep");
    expect(r.state.since).toBe(since);
    expect(r.buffer).toHaveLength(1);
    expect(handled.nextMs).toBe(21 * MIN);
  });

  it("E37: falling asleep, a person in the car: back online now, read every 15 s", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 19 * MIN }), T0 + 19 * MIN);
    const handled = await r.read(parked({ at: T0 + 40 * MIN, isUserPresent: true }), T0 + 40 * MIN);
    expect(r.state.phase).toBe("online");
    expect(r.state.since).toBe(T0 + 40 * MIN);
    expect(handled.nextMs).toBe(15 * S);
  });

  it("E73: falling asleep, the reading is in D: a drive opens exactly as from online", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 19 * MIN }), T0 + 19 * MIN);
    const from = r.writes.length;
    expect(readPolicy(r.state, T0 + 40 * MIN)).toBe("status-then-full");
    const handled = await r.read(driving({ at: T0 + 40 * MIN }), T0 + 40 * MIN);
    expect(r.state.phase).toBe("driving");
    expect(r.callsSince(from)).toEqual(["openDrive"]);
    expect(handled.nextMs).toBe(2.5 * S);
  });

  it("E42: falling asleep, read asleep: the online row closes and an asleep row opens", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 19 * MIN }), T0 + 19 * MIN);
    await r.status("asleep", T0 + 40 * MIN);
    expect(r.state.phase).toBe("asleep");
    expect(r.db.rows("SELECT state, end_date_at FROM states ORDER BY start_date_at")).toEqual([
      { state: "online", end_date_at: T0 + 40 * MIN },
      { state: "asleep", end_date_at: null },
    ]);
  });

  it("E67: after a manual suspend with a 60-min idle threshold, an idle awake car stays falling asleep", async () => {
    const r = await onlineRig(T0, { settings: { suspend_after_idle_min: 60 } });
    const answer = suspend(r.state, r.settings, T0 + MIN);
    if (!answer.ok || !answer.changed) throw new Error("suspend refused");
    r.state = answer.state;
    const handled = await r.read(parked({ at: T0 + 22 * MIN }), T0 + 22 * MIN);
    expect(r.state.phase).toBe("falling_asleep");
    expect(handled.nextMs).toBe(21 * MIN);
  });

  it("E43: a car only ever read in full still falls asleep in the machine's terms and still cuts its drives", async () => {
    // The runtime shows it online (vehicle.machine.test.ts); here, the machine's side.
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 20 * MIN }), T0 + 20 * MIN);
    expect(r.state.phase).toBe("falling_asleep");
    await r.read(driving({ at: T0 + 30 * MIN, odometer: 10_000 }), T0 + 30 * MIN);
    await r.read(parked({ at: T0 + 40 * MIN, odometer: 10_010 }), T0 + 40 * MIN);
    await r.flush();
    expect(r.db.row("SELECT end_date_at FROM drives")).toEqual({ end_date_at: T0 + 40 * MIN });
  });
});

describe("charging", () => {
  it("E26: a charging reading opens the session, its position and first sample in one write; 5 s at unknown power", async () => {
    const r = await onlineRig();
    await r.flush();
    const from = r.writes.length;
    const handled = await r.read(charging({ at: T0 + MIN, chargerPower: 0 }), T0 + MIN);
    expect(r.state.phase).toBe("charging");
    expect(r.callsSince(from)).toEqual(["openChargingProcess"]);
    expect(r.db.count("charging_processes")).toBe(1);
    expect(r.db.count("charges")).toBe(1);
    expect(handled.nextMs).toBe(5 * S);

    // A6: an opening reading that carries a charger power gets R10's charging cadence.
    const powered = await onlineRig();
    expect((await powered.read(charging({ at: T0 + MIN, chargerPower: 30 }), T0 + MIN)).nextMs).toBe(8 * S);
  });

  it("C3: a reading that brings a car online and opens a session stores its position once, as the session's", async () => {
    const r = newRig();
    await r.status("asleep", T0 - MIN);
    r.state = creditWake(r.state, T0);
    await r.read(charging({ at: T0 }), T0);
    await r.flush();
    expect(r.state.phase).toBe("charging");
    expect(r.db.count("positions", "date_at = ?", T0)).toBe(1);
    expect(r.db.row("SELECT p.date_at FROM charging_processes cp JOIN positions p ON p.id = cp.position_id")).toEqual({
      date_at: T0,
    });
  });

  it("E28: still charging adds one sample and nothing else", async () => {
    const r = await onlineRig();
    await r.read(charging({ at: T0 + MIN }), T0 + MIN);
    const from = r.writes.length;
    await r.read(charging({ at: T0 + 2 * MIN }), T0 + 2 * MIN);
    expect(r.callsSince(from)).toEqual(["insertCharges"]);
    expect(r.db.count("charges")).toBe(2);
    expect(r.buffer).toHaveLength(0);
  });

  it("E31: an offline read leaves the session open and the car charging, re-checked within 10 s", async () => {
    const r = await onlineRig();
    await r.read(charging({ at: T0 + MIN }), T0 + MIN);
    const idle = r.state.idleSince;
    const handled = await r.status("offline", T0 + 2 * MIN);
    expect(r.state.phase).toBe("charging");
    expect(r.state.idleSince).toBe(idle);
    expect(handled.nextMs).toBeLessThanOrEqual(10 * S);
    expect(r.db.row("SELECT end_date_at FROM charging_processes")).toEqual({ end_date_at: null });
  });

  it("E30: an asleep read at T completes the session with latest end T, then the car is recorded asleep", async () => {
    const r = await onlineRig();
    await r.read(charging({ at: T0 + MIN }), T0 + MIN);
    const id = r.state.chargeId;
    const from = r.writes.length;
    await r.status("asleep", T0 + 5 * MIN);
    expect(r.writes.slice(from).map((w) => [w.name, w.args])).toEqual([
      ["completeChargingProcess", [id, T0 + 5 * MIN]],
      ["startState", ["asleep", T0 + 5 * MIN]],
    ]);
    expect(r.state.phase).toBe("asleep");
  });

  it("E29: Complete writes the last position and sample, completes the session, and the car is online", async () => {
    const r = await onlineRig();
    await r.read(charging({ at: T0 + MIN }), T0 + MIN);
    await r.flush();
    const from = r.writes.length;
    await r.read(parked({ at: T0 + 2 * MIN, chargingState: "Complete" }), T0 + 2 * MIN);
    expect(r.callsSince(from)).toEqual(["insertCharges", "completeChargingProcess"]);
    // The parked position was flushed before the completion.
    expect(r.writes.find((w) => w.name === "completeChargingProcess")!.buffered).toBe(0);
    expect(r.state.phase).toBe("online");
    expect(r.db.count("charges")).toBe(2);
  });

  it("E32: a session whose open fails leaves no row and no state change, so the retry opens exactly one", async () => {
    const r = await onlineRig();
    const before = r.state;
    r.failNext = "openChargingProcess";
    await expect(r.read(charging({ at: T0 + MIN }), T0 + MIN)).rejects.toThrow();
    // The stored state is the last whose writes all succeeded.
    expect(r.checkpoints.at(-1)).toEqual(before);
    r.state = r.checkpoints.at(-1)!;
    expect(r.db.count("charging_processes")).toBe(0);
    await r.read(charging({ at: T0 + MIN + 5 * S }), T0 + MIN + 5 * S);
    expect(r.db.count("charging_processes")).toBe(1);
  });

  it("E33: 0 kWh at 50 %, 10 kWh at 70 % ten minutes later, Complete at 70 %: one session of 10 kWh, 50 → 70 %", async () => {
    const r = await onlineRig(T0);
    await r.read(charging({ at: T0 + MIN, chargeEnergyAdded: 0, batteryLevel: 50 }), T0 + MIN);
    await r.read(charging({ at: T0 + 11 * MIN, chargeEnergyAdded: 10, batteryLevel: 70 }), T0 + 11 * MIN);
    await r.read(
      parked({ at: T0 + 12 * MIN, chargingState: "Complete", chargeEnergyAdded: 10, batteryLevel: 70 }),
      T0 + 12 * MIN,
    );
    expect(
      r.db.rows("SELECT charge_energy_added, start_battery_level, end_battery_level FROM charging_processes"),
    ).toEqual([{ charge_energy_added: 10, start_battery_level: 50, end_battery_level: 70 }]);
  });
});

describe("drives", () => {
  it("E12: a reading in D opens a drive at its time with it as first position; 2.5 s", async () => {
    const r = await onlineRig();
    const handled = await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    expect(r.state.phase).toBe("driving");
    const open = r.writes.find((w) => w.name === "openDrive")!;
    expect(open.args[0]).toBe(T0 + MIN);
    expect(r.buffer).toEqual([expect.objectContaining({ driveId: r.state.drive!.id })]);
    expect(handled.nextMs).toBe(2.5 * S);
  });

  it("E13: another D reading adds one position to the drive and counts as activity", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN, odometer: 10_000 }), T0 + MIN);
    await r.read(driving({ at: T0 + MIN + 3 * S, odometer: 10_001 }), T0 + MIN + 3 * S);
    expect(r.buffer).toHaveLength(2);
    expect(r.state.phase).toBe("driving");
    expect(r.state.idleSince).toBe(T0 + MIN + 3 * S);
  });

  it("E15: a drive position is stored in SI units", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN, odometer: 1000, speed: 65 }), T0 + MIN);
    await r.flush();
    const row = r.db.row<{ speed: number; odometer: number }>(
      "SELECT speed, odometer FROM positions WHERE drive_id IS NOT NULL",
    );
    expect(row!.speed).toBe(105);
    expect(row!.odometer).toBeCloseTo(1609.344, 3);
  });

  it("E18: an unexpected shift value writes nothing and keeps driving", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    const from = r.writes.length;
    const buffered = r.buffer.length;
    const handled = await r.read(driving({ at: T0 + MIN + 3 * S, shiftState: "X" }), T0 + MIN + 3 * S);
    expect(r.writes.length).toBe(from);
    expect(r.buffer.length).toBe(buffered);
    expect(r.state.phase).toBe("driving");
    expect(handled.nextMs).toBe(2.5 * S);
  });

  it("E17: no shift state and no charge data closes the drive; online", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    const bare = vehicleData({ at: T0 + 2 * MIN, shiftState: null });
    bare.charge_state = null;
    await r.read(bare, T0 + 2 * MIN);
    expect(r.writes.some((w) => w.name === "closeDrive")).toBe(true);
    expect(r.state.phase).toBe("online");
  });

  it("E14: P ends the drive with its last position; online, and not falling asleep on it", async () => {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + 30 * MIN, odometer: 10_000 }), T0 + 30 * MIN);
    await r.read(parked({ at: T0 + 31 * MIN, shiftState: "P", odometer: 10_005 }), T0 + 31 * MIN);
    expect(r.state.phase).toBe("online");
    const close = r.writes.find((w) => w.name === "closeDrive")!;
    expect(close.buffered).toBe(0);
    expect(r.db.row("SELECT end_date_at FROM drives")).toEqual({ end_date_at: T0 + 31 * MIN });
  });

  it("E16: 1000, D 1000, D 1010, P 1020 two minutes in all: one drive of ≈ 32.19 km, 2 min, with an end", async () => {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + 1 * S, odometer: 1000 }), T0 + 1 * S);
    await r.read(driving({ at: T0 + 60 * S, odometer: 1010 }), T0 + 60 * S);
    await r.read(parked({ at: T0 + 121 * S, odometer: 1020 }), T0 + 121 * S);
    await r.flush();
    const drive = r.db.row<{ distance: number; duration_min: number; end_date_at: number }>(
      "SELECT distance, duration_min, end_date_at FROM drives",
    )!;
    expect(drive.distance).toBeCloseTo(32.19, 2);
    expect(drive.duration_min).toBe(2);
    expect(drive.end_date_at).toBe(T0 + 121 * S);
    expect(r.db.count("positions")).toBeGreaterThanOrEqual(4);
  });

  it("E75: full readings only (P, D 10 min later, D, P): one drive with an end", async () => {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + 10 * MIN, odometer: 1000 }), T0 + 10 * MIN);
    await r.read(driving({ at: T0 + 11 * MIN, odometer: 1003 }), T0 + 11 * MIN);
    await r.read(parked({ at: T0 + 12 * MIN, odometer: 1005 }), T0 + 12 * MIN);
    expect(r.db.rows("SELECT end_date_at FROM drives")).toEqual([{ end_date_at: T0 + 12 * MIN }]);
  });
});

describe("drive while unreachable", () => {
  /** Driving from T0 + 1 min, the last full reading at `T0 + 2 min` with ideal range `range`. */
  async function drivingRig(range = 180): Promise<MachineRig> {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + MIN, odometer: 1000, idealRange: range }), T0 + MIN);
    await r.read(driving({ at: T0 + 2 * MIN, odometer: 1005, idealRange: range }), T0 + 2 * MIN);
    return r;
  }

  /** `n` offline status reads 5 s apart from T0 + 2 min. */
  async function lose(r: MachineRig, n: number) {
    let last = { nextMs: 0 };
    for (let i = 1; i <= n; i++) last = await r.status("offline", T0 + 2 * MIN + i * 5 * S);
    return last.nextMs;
  }

  it("E25: an asleep read at T closes the drive with latest end T, and the car is recorded asleep", async () => {
    for (const lost of [0, 3, 17]) {
      const r = await drivingRig();
      await lose(r, lost);
      const id = r.state.drive!.id;
      await r.status("asleep", T0 + 4 * MIN);
      const close = r.writes.find((w) => w.name === "closeDrive")!;
      expect(close.args).toEqual([id, T0 + 4 * MIN]);
      expect(r.state.phase).toBe("asleep");
      expect(openState()?.state).toBe("asleep");
      r.close();
    }
  });

  it("E19: offline keeps driving on a 5 s re-check; after sixteen more it is 60 s, the drive still open", async () => {
    const r = await drivingRig();
    expect(await lose(r, 1)).toBe(5 * S);
    expect(r.state.phase).toBe("driving");
    expect(await lose(r, 15)).toBe(5 * S);
    expect((await r.status("offline", T0 + 4 * MIN)).nextMs).toBe(60 * S);
    expect(r.state.phase).toBe("driving");
    expect(r.writes.some((w) => w.name === "closeDrive")).toBe(false);
  });

  it("E21: offline-while-driving, 12 min after the last reading: the drive stays open", async () => {
    const r = await drivingRig();
    await lose(r, 17);
    await r.status("offline", T0 + 14 * MIN);
    expect(r.state.phase).toBe("driving");
    expect(r.writes.some((w) => w.name === "closeDrive")).toBe(false);
  });

  it("E20: offline-while-driving, 18 min after: closed with no end bound, then recorded offline", async () => {
    const r = await drivingRig();
    await lose(r, 17);
    await r.status("offline", T0 + 20 * MIN);
    const close = r.writes.find((w) => w.name === "closeDrive")!;
    expect(close.args).toEqual([expect.any(Number), undefined]);
    expect(r.state.phase).toBe("offline");
    expect(openState()).toEqual({ state: "offline", start_date_at: T0 + 20 * MIN });
  });

  it("E23: back after 8 min in D with exactly 5 miles more range: no session, the drive continues", async () => {
    const r = await drivingRig(180);
    await lose(r, 17);
    await r.read(driving({ at: T0 + 10 * MIN, odometer: 1006, idealRange: 185 }), T0 + 10 * MIN);
    expect(r.state.phase).toBe("driving");
    expect(r.writes.some((w) => w.name === "synthesizeChargingProcess" || w.name === "closeDrive")).toBe(false);
  });

  it("E22: back 45 min later parked with 25 miles more: drive closed at the new time, one reconstructed session, online", async () => {
    const r = await drivingRig(180);
    await lose(r, 17);
    const at = T0 + 47 * MIN;
    await r.read(parked({ at, odometer: 1010, idealRange: 205 }), at);
    expect(r.writes.find((w) => w.name === "closeDrive")!.args[1]).toBe(at);
    const synth = r.writes.find((w) => w.name === "synthesizeChargingProcess")!;
    expect(synth.args[2]).toBe(T0 + 2 * MIN);
    expect(r.db.row("SELECT reconstructed, start_date_at, end_date_at FROM charging_processes")).toEqual({
      reconstructed: 1,
      start_date_at: T0 + 2 * MIN,
      end_date_at: at,
    });
    expect(r.state.phase).toBe("online");
  });

  it("E24: back 17 min later parked with no gain: closed, no session, online", async () => {
    const r = await drivingRig();
    await lose(r, 17);
    await r.read(parked({ at: T0 + 19 * MIN, odometer: 1008, idealRange: 180 }), T0 + 19 * MIN);
    expect(r.writes.filter((w) => w.name === "closeDrive")).toHaveLength(1);
    expect(r.db.count("charging_processes")).toBe(0);
    expect(r.state.phase).toBe("online");
  });

  it("E74: a drive timed out; 50 min after the last reading it is back, parked, 22 miles up: a reconstructed session, no second close", async () => {
    const r = await drivingRig(180);
    await lose(r, 17);
    await r.status("offline", T0 + 18 * MIN); // times out
    expect(r.state.phase).toBe("offline");
    await r.status("online", T0 + 52 * MIN - 15 * S);
    const at = T0 + 52 * MIN;
    expect(await pass(r, "online", at, parked({ at, odometer: 1008, idealRange: 202 }))).toBe(true);
    expect(r.writes.filter((w) => w.name === "closeDrive")).toHaveLength(1);
    expect(r.writes.filter((w) => w.name === "synthesizeChargingProcess")).toHaveLength(1);
    expect(r.state.phase).toBe("online");
  });

  it("E78: back 30 min later parked and charging, no gain: in one poll the drive closes, the car comes online, a session opens", async () => {
    const r = await drivingRig();
    await lose(r, 17);
    await r.read(charging({ at: T0 + 32 * MIN, shiftState: null, odometer: 1008, idealRange: 180 }), T0 + 32 * MIN);
    expect(r.state.phase).toBe("charging");
    expect(r.db.row("SELECT end_date_at IS NOT NULL AS closed FROM drives")).toEqual({ closed: 1 });
    expect(r.db.count("charging_processes")).toBe(1);

    // The same within the first ~80 s: one offline read, then parked and charging 5 s later.
    const quick = await drivingRig();
    rig = quick;
    await lose(quick, 1);
    await quick.read(
      charging({ at: T0 + 2 * MIN + 10 * S, shiftState: null, odometer: 1006, idealRange: 180 }),
      T0 + 2 * MIN + 10 * S,
    );
    expect(quick.state.phase).toBe("charging");
    expect(quick.db.row("SELECT end_date_at IS NOT NULL AS closed FROM drives")).toEqual({ closed: 1 });
    expect(quick.db.count("charging_processes")).toBe(1);
    r.close();
  });
});

describe("cold start (machine side)", () => {
  it("E79: two consecutive online reads before the first full one; an asleep read in between starts the count again", async () => {
    const r = newRig({ confirmWake: true, leftovers: true });
    expect(await pass(r, "online", T0)).toBe(false);
    expect(await pass(r, "online", T0 + 15 * S)).toBe(true);
    expect(r.state.phase).toBe("online");

    const again = newRig({ confirmWake: true, leftovers: true });
    expect(await pass(again, "online", T0)).toBe(false);
    expect(await pass(again, "asleep", T0 + 15 * S)).toBe(false);
    expect(await pass(again, "online", T0 + 30 * S)).toBe(false);
    expect(await pass(again, "online", T0 + 45 * S)).toBe(true);
    r.close();
  });

  it("E80 (machine side): the first accepted reading asks for the leftovers to be closed, saying what the car is doing; only once", async () => {
    const r = newRig({ leftovers: true });
    await r.read(parked({ at: T0 }), T0);
    await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    expect(r.leftovers).toEqual([{ driving: false, charging: false, updating: false }]);

    const moving = newRig({ leftovers: true });
    await moving.read(driving({ at: T0 }), T0);
    expect(moving.leftovers).toEqual([{ driving: true, charging: false, updating: false }]);
    r.close();
  });
});

describe("updates", () => {
  it("E44: installing opens an install at the reading's time; 15 s", async () => {
    const r = await onlineRig();
    const handled = await r.read(parked({ at: T0 + MIN, updateStatus: "installing" }), T0 + MIN);
    expect(r.state.phase).toBe("updating");
    expect(r.db.row("SELECT start_date_at, end_date_at FROM updates")).toEqual({
      start_date_at: T0 + MIN,
      end_date_at: null,
    });
    expect(handled.nextMs).toBe(15 * S);
  });

  it("E45: still installing writes nothing", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + MIN, updateStatus: "installing" }), T0 + MIN);
    const from = r.writes.length;
    await r.read(parked({ at: T0 + 2 * MIN, updateStatus: "installing" }), T0 + 2 * MIN);
    expect(r.writes.length).toBe(from);
    // A reading without the block changes nothing either, re-read in 5 s.
    const bare = parked({ at: T0 + 3 * MIN });
    delete bare.vehicle_state!.software_update;
    expect((await r.read(bare, T0 + 3 * MIN)).nextMs).toBe(5 * S);
    expect(r.state.phase).toBe("updating");
  });

  it("E47: available means cancelled: the install row is discarded", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + MIN, updateStatus: "installing" }), T0 + MIN);
    await r.read(parked({ at: T0 + 2 * MIN, updateStatus: "available" }), T0 + 2 * MIN);
    expect(r.db.count("updates")).toBe(0);
    expect(r.state.phase).toBe("online");
  });

  it('E46: status "" with car_version "2025.8.3 abc123" finishes the install with that version; online', async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + MIN, updateStatus: "installing" }), T0 + MIN);
    await r.read(parked({ at: T0 + 30 * MIN, updateStatus: "", carVersion: "2025.8.3 abc123" }), T0 + 30 * MIN);
    expect(r.db.row("SELECT version, end_date_at FROM updates")).toEqual({
      version: "2025.8.3 abc123",
      end_date_at: T0 + 30 * MIN,
    });
    expect(r.state.phase).toBe("online");
  });

  it("R46: asleep or offline reads during an install change nothing but count as activity", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + MIN, updateStatus: "installing" }), T0 + MIN);
    const handled = await r.status("asleep", T0 + 5 * MIN);
    expect(r.state.phase).toBe("updating");
    expect(r.state.idleSince).toBe(T0 + 5 * MIN);
    expect(handled.nextMs).toBeLessThanOrEqual(10 * S);
  });
});

describe("timeline and rest times", () => {
  it("E2: fresh, online read, parked reading: online row at the reading's time, identity, one position, and no sleep", async () => {
    const r = newRig({ now: T0 + 3_600_000 });
    expect(await pass(r, "online", T0 + 3_600_000, parked({ at: T0 }))).toBe(true);
    await r.flush();
    expect(openState()).toEqual({ state: "online", start_date_at: T0 });
    expect(r.writes.map((w) => w.name)).toEqual(["startState", "updateCar"]);
    expect(r.db.row("SELECT model, trim_badging FROM cars")).toEqual({ model: "3", trim_badging: "74d" });
    expect(r.db.count("positions")).toBe(1);
    expect(r.state.phase).toBe("online");
  });

  it("E51: no rest times; an asleep read at T sets both to T; offline the same", async () => {
    for (const status of ["asleep", "offline"] as const) {
      const r = newRig();
      await r.status(status, T0);
      expect([r.state.restDriveAt, r.state.restChargeAt]).toEqual([T0, T0]);
      r.close();
    }
  });

  it("E52: an online read leaves the rest times as they were", async () => {
    const r = newRig();
    await r.status("asleep", T0 - 45 * S);
    await r.status("online", T0);
    expect([r.state.restDriveAt, r.state.restChargeAt]).toEqual([T0 - 45 * S, T0 - 45 * S]);
  });

  it("E53: a parked reading timed T, handled 20 ms later, sets both to T", async () => {
    const r = newRig();
    await r.read(parked({ at: T0 }), T0 + 20);
    expect([r.state.restDriveAt, r.state.restChargeAt]).toEqual([T0, T0]);
  });

  it("E54: a driving reading leaves 'not driving'; a charging one moves 'not driving' but not 'not charging'", async () => {
    const r = newRig();
    await r.status("asleep", T0 - 45 * S);
    r.state = { ...r.state, phase: "online" };
    await r.read(driving({ at: T0 }), T0);
    expect(r.state.restDriveAt).toBe(T0 - 45 * S);

    const c = newRig();
    await c.status("asleep", T0 - 45 * S);
    c.state = { ...c.state, phase: "online" };
    await c.read(charging({ at: T0 }), T0);
    expect([c.state.restDriveAt, c.state.restChargeAt]).toEqual([T0, T0 - 45 * S]);
    r.close();
  });

  it("E55: the opens carry the rest times as their earliest start", async () => {
    const r = await onlineRig(T0 - 5 * MIN);
    r.state = { ...r.state, restDriveAt: T0 - 120 * S, restChargeAt: T0 - 40 * S };
    await r.read(driving({ at: T0 }), T0);
    expect(r.writes.find((w) => w.name === "openDrive")!.args[2]).toBe(T0 - 120 * S);

    const c = await onlineRig(T0 - 5 * MIN);
    c.state = { ...c.state, restDriveAt: T0 - 120 * S, restChargeAt: T0 - 40 * S };
    await c.read(charging({ at: T0 }), T0);
    expect(c.writes.find((w) => w.name === "openChargingProcess")!.args[2]).toBe(T0 - 40 * S);
    r.close();
  });

  it("R60–R63: the timeline has no gaps or overlaps across online, asleep and offline", async () => {
    const r = newRig();
    await r.status("asleep", T0);
    await r.status("online", T0 + MIN);
    await r.read(parked({ at: T0 + MIN + 15 * S }), T0 + MIN + 15 * S);
    await r.status("offline", T0 + 10 * MIN);
    const rows = r.db.rows<{ state: string; start_date_at: number; end_date_at: number | null }>(
      "SELECT state, start_date_at, end_date_at FROM states ORDER BY start_date_at",
    );
    expect(rows.map((row) => row.state)).toEqual(["asleep", "online", "offline"]);
    for (let i = 1; i < rows.length; i++) expect(rows[i - 1]!.end_date_at).toBe(rows[i]!.start_date_at);
  });
});

describe("stale readings and robustness", () => {
  it("E48: a reading older than the last is ignored entirely; 2 s", async () => {
    const r = newRig();
    await r.status("asleep", T0 - MIN);
    await r.status("online", T0);
    r.state = creditWake(r.state, r.state.since);
    await r.read(parked({ at: T0 + 30 * S }), T0 + 30 * S);
    await r.status("online", T0 + 40 * S); // an online read of an online car: no count
    const before = { ...r.state };
    const from = r.writes.length;
    const handled = await r.read(parked({ at: T0, batteryLevel: 10 }), T0 + 45 * S);
    expect(handled.stale).toBe(true);
    expect(handled.nextMs).toBe(2 * S);
    expect(r.writes.length).toBe(from);
    expect(r.state).toEqual(before);
    expect(r.state.last!.drive_state!.timestamp).toBe(T0 + 30 * S);
  });

  it("E49: a reading as new as the last, or newer, is never stale", async () => {
    const r = await onlineRig();
    expect((await r.read(parked({ at: T0 }), T0 + S)).stale).toBe(false);
    expect((await r.read(parked({ at: T0 + S }), T0 + 2 * S)).stale).toBe(false);
    const untimed = parked();
    untimed.drive_state!.timestamp = null;
    expect((await r.read(untimed, T0 + 3 * S)).stale).toBe(false);
  });

  it("E50: online, no shift state and no charge data: online", async () => {
    const r = await onlineRig();
    const bare = vehicleData({ at: T0 + MIN, shiftState: null });
    bare.charge_state = null;
    await r.read(bare, T0 + MIN);
    expect(r.state.phase).toBe("online");
  });
});

describe("writing", () => {
  it("E56: a drive opened by a reading gets that reading as a position with the drive's real id; positions precede the close", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN, odometer: 1000 }), T0 + MIN);
    const id = r.state.drive!.id;
    expect(id).toBeGreaterThan(0);
    await r.read(parked({ at: T0 + 2 * MIN, odometer: 1001 }), T0 + 2 * MIN);
    // Every write but a position emptied the store first.
    for (const write of r.writes) expect(write.buffered).toBe(0);
    expect(r.db.rows("SELECT DISTINCT drive_id FROM positions WHERE drive_id IS NOT NULL")).toEqual([{ drive_id: id }]);
  });

  it("E57: live hands over the bounds and the first reading; replay hands over none", async () => {
    const run = async (live: boolean) => {
      const r = await onlineRig(T0, { live });
      r.state = { ...r.state, restDriveAt: T0 - 50 * S };
      await r.read(driving({ at: T0 + MIN }), T0 + MIN);
      await r.status("asleep", T0 + 5 * MIN);
      await r.status("online", T0 + 6 * MIN);
      r.state = creditWake(r.state, r.state.since);
      await r.read(charging({ at: T0 + 7 * MIN }), T0 + 7 * MIN);
      await r.status("asleep", T0 + 8 * MIN);
      const calls = Object.fromEntries(r.writes.map((w) => [w.name, w.args]));
      r.close();
      return calls;
    };
    const live = await run(true);
    expect(live.openDrive).toEqual([T0 + MIN, expect.objectContaining({ date_at: T0 + MIN }), T0 - 50 * S]);
    expect(live.closeDrive![1]).toBe(T0 + 5 * MIN);
    expect(live.completeChargingProcess![1]).toBe(T0 + 8 * MIN);
    expect(live.openChargingProcess![2]).toBe(T0 + 5 * MIN);

    const replay = await run(false);
    expect(replay.openDrive).toEqual([T0 + MIN]);
    expect(replay.closeDrive![1]).toBeUndefined();
    expect(replay.completeChargingProcess![1]).toBeUndefined();
    expect(replay.openChargingProcess![2]).toBeNull();
  });

  it("E58: three driving readings 2.5 s apart: the later positions wait in the store", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    const inDb = r.db.count("positions");
    await r.read(driving({ at: T0 + MIN + 2_500 }), T0 + MIN + 2_500);
    await r.read(driving({ at: T0 + MIN + 5_000 }), T0 + MIN + 5_000);
    expect(r.db.count("positions")).toBe(inDb);
    expect(r.buffer).toHaveLength(3);
  });
});

describe("manual commands", () => {
  it("E64: suspend refused while sentry is on, with its message; accepted after a clean reading", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + MIN, sentryMode: true }), T0 + MIN);
    const refused = suspend(r.state, r.settings, T0 + 2 * MIN);
    expect(refused).toEqual({ ok: false, reason: expect.stringContaining("Sentry") });

    await r.read(parked({ at: T0 + 3 * MIN }), T0 + 3 * MIN);
    const accepted = suspend(r.state, r.settings, T0 + 4 * MIN);
    if (!accepted.ok || !accepted.changed) throw new Error("refused");
    expect(accepted.state.phase).toBe("falling_asleep");
    expect(accepted.state.since).toBe(T0 + 4 * MIN);
    expect(accepted.state.idleSince).toBe(r.state.idleSince);
    expect(accepted.nextMs).toBe(21 * MIN);
    expect(accepted.effects).toEqual([{ kind: "position", reading: r.state.last!, drive: null }]);
  });

  it("E65: suspend refused while driving, naming it; accepted with no change while asleep; refused with no reading", async () => {
    const r = await onlineRig();
    await r.read(driving({ at: T0 + MIN }), T0 + MIN);
    expect(suspend(r.state, r.settings, T0)).toEqual({ ok: false, reason: expect.stringContaining("driving") });
    const asleep = { ...r.state, phase: "asleep" as const, drive: null };
    expect(suspend(asleep, r.settings, T0)).toEqual({ ok: true, changed: false });
    const noReading = { ...r.state, phase: "online" as const, drive: null, last: null };
    expect(suspend(noReading, r.settings, T0)).toEqual({ ok: false, reason: expect.stringMatching(/no reading/i) });
    expect(suspend({ ...noReading, phase: "unknown" }, r.settings, T0)).toEqual({
      ok: false,
      reason: expect.stringContaining("unknown"),
    });
  });

  it("E66: resume from falling asleep: online, idle clock reset, next poll in 1 s", async () => {
    const r = await onlineRig();
    await r.read(parked({ at: T0 + 20 * MIN }), T0 + 20 * MIN);
    const answer = resume(r.state, T0 + 21 * MIN);
    expect(answer).toMatchObject({ changed: true, nextMs: 1 * S });
    expect(answer.state).toMatchObject({ phase: "online", since: T0 + 21 * MIN, idleSince: T0 + 21 * MIN });
  });

  it("E76: resume on an online or asleep car changes no state; the next poll comes within 10 s; asleep stays status-only", async () => {
    const r = await onlineRig();
    const online = resume(r.state, T0 + MIN);
    expect(online.state).toBe(r.state);
    expect(online.nextMs).toBeLessThanOrEqual(10 * S);

    await r.status("asleep", T0 + 2 * MIN);
    const asleep = resume(r.state, T0 + 3 * MIN);
    expect(asleep.state.phase).toBe("asleep");
    expect(asleep.nextMs).toBeLessThanOrEqual(10 * S);
    expect(readPolicy(asleep.state, T0 + 3 * MIN)).toBe("status-only");
  });
});

describe("cadence table", () => {
  it("R10: the fixed intervals", () => {
    expect(CADENCE).toMatchObject({
      steadyAsleep: 60 * S,
      confirmWake: 15 * S,
      online: 15 * S,
      blockedSlow: 30 * S,
      driving: 2.5 * S,
      driveLostFast: 5 * S,
      driveLostSlow: 60 * S,
      updating: 15 * S,
      updatingNoBlock: 5 * S,
      resumed: 1 * S,
      stale: 2 * S,
    });
    expect(CADENCE.recheck).toBeGreaterThanOrEqual(5 * S);
    expect(CADENCE.recheck).toBeLessThanOrEqual(10 * S);
    expect(DEFAULT_SLEEP_SETTINGS).toEqual({ suspend_min: 21, suspend_after_idle_min: 15, req_not_unlocked: false });
  });
});

describe("readings without a time of their own (review L4)", () => {
  it("are written at the caller's now, not the wall clock", async () => {
    const r = newRig({ live: false });
    const untimed = parked();
    untimed.drive_state!.timestamp = null;
    untimed.vehicle_state!.timestamp = null;
    await r.read(untimed, T0 - 3_600_000);
    await r.flush();
    expect(r.db.rows("SELECT date_at FROM positions")).toEqual([{ date_at: T0 - 3_600_000 }]);
    expect(r.db.row("SELECT start_date_at FROM states")).toEqual({ start_date_at: T0 - 3_600_000 });
    // The reading kept is the one that came.
    expect(r.state.last!.drive_state!.timestamp).toBeNull();
  });

  it("still times out an unreachable drive after DRIVE_TIMEOUT_MS (R41)", async () => {
    const r = await onlineRig(T0);
    const untimed = driving({ at: T0 + MIN, odometer: 1000 });
    untimed.drive_state!.timestamp = null;
    untimed.vehicle_state!.timestamp = null;
    await r.read(untimed, T0 + MIN);
    expect(r.state.phase).toBe("driving");
    for (let i = 1; i <= 17; i++) await r.status("offline", T0 + MIN + i * 5 * S);
    expect(r.state.phase).toBe("driving");
    await r.status("offline", T0 + 20 * MIN);
    expect(r.state.phase).toBe("offline");
    expect(r.state.lostDrive).toBe(true);
  });
});

describe("PR #54 review regressions", () => {
  it("status: online while driving keeps the drive open without counting it unreachable", async () => {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + MIN, odometer: 1000 }), T0 + MIN);
    const res = await r.status("online", T0 + 20 * MIN);
    expect(r.state.phase).toBe("driving");
    expect(r.state.drive!.lost).toBe(0);
    expect(res.nextMs).toBe(CADENCE.recheck);
    expect(r.db.count("drives", "end_date_at IS NULL")).toBe(1);
  });

  it("closing a drive after an offline spell records the arriving parked position", async () => {
    const r = await onlineRig(T0);
    await r.read(driving({ at: T0 + MIN, odometer: 1000 }), T0 + MIN);
    await r.read(driving({ at: T0 + 2 * MIN, odometer: 1005 }), T0 + 2 * MIN);
    for (let i = 1; i <= 17; i++) await r.status("offline", T0 + 2 * MIN + i * 5 * S);
    expect(r.state.phase).toBe("driving");
    await r.read(parked({ at: T0 + 25 * MIN, odometer: 1008 }), T0 + 25 * MIN);
    await r.flush();
    expect(r.state.phase).toBe("online");
    expect(r.db.count("positions", "drive_id IS NULL AND date_at = ?", T0 + 25 * MIN)).toBe(1);
  });

  it("ending a charging session clears trailDueAt so trailCheck does not duplicate the parked position", async () => {
    const r = await onlineRig(T0);
    await r.read(charging({ at: T0 + MIN, chargerPower: 11 }), T0 + MIN);
    r.state = { ...r.state, trailDueAt: T0 + 5 * MIN };
    await r.read(parked({ at: T0 + 6 * MIN, chargingState: "Complete" }), T0 + 6 * MIN);
    expect(r.state.phase).toBe("online");
    expect(r.state.trailDueAt).toBeNull();
  });

  it("manual suspend clears trailDueAt", async () => {
    const r = await onlineRig(T0);
    r.state = { ...r.state, trailDueAt: T0 + 5 * MIN };
    const answer = suspend(r.state, r.settings, T0 + 2 * MIN);
    expect(answer.ok && answer.changed).toBe(true);
    if (answer.ok && answer.changed) expect(answer.state.trailDueAt).toBeNull();
  });
});
