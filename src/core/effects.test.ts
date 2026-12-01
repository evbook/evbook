import { describe, expect, it } from "bun:test";
import type { BufferedPosition } from "./bufferedPosition";
import { applyDecision, type EffectSink, type WritePolicy } from "./effects";
import { PENDING_ID, type Decision, type FsmData } from "./fsm";
import { replay } from "./import/replay";
import { createCharge, createPosition, identify } from "./tesla/payload";
import { charging, driving, parked } from "../../test/fixtures";

const T0 = 1_700_000_000_000;

function data(overrides: Partial<FsmData> = {}): FsmData {
  return {
    state: { name: "online" },
    lastUsedAt: T0,
    lastStateChangeAt: T0,
    lastResponse: null,
    onlineProbeStreak: 0,
    ...overrides,
  };
}

/** Every write, as `[method, ...args]`; `fail` names the methods that throw. */
function recordingSink(fail: (keyof EffectSink)[] = []) {
  const calls: [string, ...unknown[]][] = [];
  let nextId = 100;
  const record =
    (name: keyof EffectSink, answer: () => unknown = () => undefined) =>
    async (...args: unknown[]) => {
      calls.push([name, ...args]);
      if (fail.includes(name)) throw new Error(`${name} failed`);
      return answer();
    };
  const sink: EffectSink & { insertPositions(rows: BufferedPosition[]): Promise<number | null> } = {
    startState: record("startState"),
    updateCar: record("updateCar"),
    openDrive: record("openDrive", () => ++nextId),
    closeDrive: record("closeDrive", () => ({ deleted: false, distance: 1.5, durationMin: 3 })),
    openChargingProcess: record("openChargingProcess", () => ++nextId),
    insertCharges: record("insertCharges"),
    completeChargingProcess: record("completeChargingProcess", () => ({ energyAdded: 7, durationMin: 30 })),
    openUpdate: record("openUpdate", () => ++nextId),
    finishUpdate: record("finishUpdate"),
    cancelUpdate: record("cancelUpdate"),
    synthesizeChargingProcess: record("synthesizeChargingProcess"),
    insertPositions: async (rows: BufferedPosition[]) => {
      calls.push(["insertPositions", rows.length]);
      return null;
    },
  } as never;
  return { sink, calls };
}

/** A policy that keeps positions in memory, as either executor does. */
function memoryPolicy(spans: boolean, calls: [string, ...unknown[]][]): WritePolicy & { held: BufferedPosition[] } {
  const held: BufferedPosition[] = [];
  return {
    spans,
    held,
    position: async (row) => {
      held.push(row);
    },
    flush: async () => {
      if (held.length) calls.push(["flush", held.splice(0).length]);
    },
    log: () => {},
  };
}

const POLICIES = [
  { name: "live", spans: true },
  { name: "replay", spans: false },
] as const;

describe.each(POLICIES)("applyDecision ($name)", ({ spans }) => {
  it("opens a charge with its first sample in one write, so a failed sample cannot leave a second session", async () => {
    // Were the sample written on its own, this would throw after the session existed.
    const { sink, calls } = recordingSink(["insertCharges"]);
    const v = charging({ at: T0 });
    const decision: Decision = {
      effects: [
        { type: "open_charging_process", at: T0, position: createPosition(v), quietAt: T0 - 60_000 },
        { type: "insert_charge", cprocId: PENDING_ID, attrs: createCharge(v) },
      ],
      next: { name: "charging", cprocId: PENDING_ID },
      scheduleS: 10,
    };

    const { next, openedId } = await applyDecision(sink, memoryPolicy(spans, calls), data(), decision, null, T0);

    expect(calls.map(([name]) => name)).toEqual(["openChargingProcess"]);
    expect(calls[0]![4]).toEqual(createCharge(v));
    expect(openedId).toBe(101);
    expect(next.state).toEqual({ name: "charging", cprocId: 101 });
  });

  it("writes the positions taken before any other effect, and gives them the drive it opened", async () => {
    const { sink, calls } = recordingSink();
    const policy = memoryPolicy(spans, calls);
    const v = driving({ at: T0 });
    const decision: Decision = {
      effects: [
        { type: "open_drive", at: T0, attrs: createPosition(v), quietAt: null },
        { type: "insert_position", driveId: PENDING_ID, attrs: createPosition(v) },
        { type: "update_car", attrs: identify(v) },
      ],
      next: { name: "driving", sub: { kind: "available" }, driveId: PENDING_ID },
      scheduleS: 2,
    };

    await applyDecision(sink, policy, data(), decision, null, T0);

    expect(calls.map(([name]) => name)).toEqual(["openDrive", "flush", "updateCar"]);
    expect(policy.held).toEqual([]);
  });

  it("learns nothing from a payload the reducer discarded as stale", async () => {
    const { sink, calls } = recordingSink();
    const newer = parked({ at: T0 });
    const current = data({ lastResponse: newer, notDrivingAt: T0, notChargingAt: T0, onlineProbeStreak: 2 });
    const stale = parked({ at: T0 - 60_000 });
    const decision: Decision = {
      effects: [{ type: "log", level: "warn", message: "Discarded stale vehicle_data" }],
      next: current.state,
      scheduleS: 2,
      discarded: true,
    };

    const { next } = await applyDecision(
      sink,
      memoryPolicy(spans, calls),
      current,
      decision,
      { type: "vehicle_data", data: stale },
      T0 + 1_000,
    );

    expect(next.lastResponse).toBe(newer);
    expect(next).toMatchObject({ notDrivingAt: T0, notChargingAt: T0, onlineProbeStreak: 2 });
  });
});

describe("the write policies", () => {
  const v = driving({ at: T0 });
  const decision: Decision = {
    effects: [
      { type: "close_drive", driveId: 7, seenAt: T0 },
      { type: "open_drive", at: T0, attrs: createPosition(v), quietAt: T0 - 30_000 },
      { type: "complete_charging_process", cprocId: 9, seenAt: T0 },
    ],
    next: { name: "driving", sub: { kind: "available" }, driveId: PENDING_ID },
    scheduleS: 2,
  };

  it("hands the repo what polling could not see, live", async () => {
    const { sink, calls } = recordingSink();
    await applyDecision(sink, memoryPolicy(true, calls), data(), decision, null, T0);
    expect(calls).toEqual([
      ["closeDrive", 7, T0],
      ["openDrive", T0, createPosition(v), T0 - 30_000],
      ["completeChargingProcess", 9, T0],
    ]);
  });

  it("leaves the spans out of a replay, where the silences are not readings", async () => {
    const { sink, calls } = recordingSink();
    await applyDecision(sink, memoryPolicy(false, calls), data(), decision, null, T0);
    expect(calls).toEqual([
      ["closeDrive", 7, undefined],
      ["openDrive", T0],
      ["completeChargingProcess", 9, undefined],
    ]);
  });
});

describe("replay through the shared executor", () => {
  async function* snapshots(...list: ReturnType<typeof parked>[]) {
    for (const data of list) yield { at: data.drive_state!.timestamp!, data };
  }

  it("does not take a stale snapshot for the newest reading", async () => {
    // Two sources merged out of order: the car's clock says the third is older.
    const first = parked({ at: T0 });
    const second = parked({ at: T0 + 120_000, odometer: 1001 });
    // In gear, so replay dispatches it rather than thinning it out.
    const stale = parked({ at: T0 + 60_000, odometer: 1000.5, shiftState: "D" });
    const { sink } = recordingSink();

    const result = await replay(snapshots(first, second, { ...stale }), sink, {
      settings: { suspend_min: 21, suspend_after_idle_min: 15, req_not_unlocked: false },
    });

    // The export ended, so the car went to sleep; what it last knew is the newest reading.
    expect(result.state.fsm.lastResponse?.drive_state?.timestamp).toBe(T0 + 120_000);
  });

  it("counts a charge's first sample, now written with its session", async () => {
    const samples = [0, 1, 2].map((i) => charging({ at: T0 + i * 60_000, chargeEnergyAdded: i, batteryLevel: 50 + i }));
    const { sink, calls } = recordingSink();

    const result = await replay(snapshots(...samples), sink, {
      settings: { suspend_min: 21, suspend_after_idle_min: 15, req_not_unlocked: false },
    });

    expect(calls.filter(([name]) => name === "openChargingProcess")).toHaveLength(1);
    expect(result.state.counters.chargingProcesses).toBe(1);
    expect(result.state.counters.charges).toBe(1 + calls.filter(([name]) => name === "insertCharges").length);
    expect(result.state.counters.energyAddedKwh).toBe(7);
  });
});
