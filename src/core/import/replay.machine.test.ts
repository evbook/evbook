import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { vehicleData } from "../../../test/fixtures";
import { localDb, type LocalDb } from "../../../test/local-db";
import { parseMachineState } from "../machine/state";
import { replay, type ReplayState } from "./replay";
import { ImportRepo } from "./repo";
import type { ImportSnapshot } from "./types";

/**
 * The Tessie replay through the state machine (clean-room-specs/M5 E60–E63,
 * R83, and M6 E49), on the Node platform's SQLite; the kept
 * `replay.workerd.test.ts` runs the same engine on D1.
 */

const CAR = 90;
const T0 = Date.UTC(2024, 4, 1, 10, 0, 0);
const MIN = 60_000;
const SETTINGS = { suspend_min: 21, suspend_after_idle_min: 15, req_not_unlocked: false };

let db: LocalDb;
let fetchSpy: ReturnType<typeof spyOn>;

beforeEach(() => {
  db = localDb(CAR);
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation((() => Promise.reject(new Error("offline"))) as never);
});

afterEach(() => {
  db.close();
  fetchSpy.mockRestore();
});

const repo = () => new ImportRepo(db.db, CAR, { enabled: false }, { statesAbove: 0, before: Number.MAX_SAFE_INTEGER });

function snap(minutes: number, overrides: Parameters<typeof vehicleData>[0] = {}): ImportSnapshot {
  const at = T0 + minutes * MIN;
  return { at, data: vehicleData({ ...overrides, at }) };
}

async function* stream(snapshots: ImportSnapshot[]): AsyncIterable<ImportSnapshot> {
  yield* snapshots;
}

/** Replay in slices of `size` snapshots, the carried state through JSON each time. */
async function sliced(snapshots: ImportSnapshot[], size: number): Promise<ReplayState> {
  let state: ReplayState | undefined;
  for (let offset = 0; offset < snapshots.length; offset += size) {
    let seen = 0;
    const result = await replay(stream(snapshots.slice(offset)), repo(), {
      settings: SETTINGS,
      resume: state,
      stopAfter: () => ++seen >= size,
    });
    state = JSON.parse(JSON.stringify(result.state)) as ReplayState;
    if (result.done) break;
  }
  return state!;
}

describe("the replay", () => {
  it("E60: two sources merged out of order: the older snapshot is ignored and the last accepted reading is the newest", async () => {
    const { state } = await replay(
      stream([snap(0, { shiftState: "P" }), snap(2, { shiftState: "P" }), snap(1, { shiftState: "D" })]),
      repo(),
      { settings: SETTINGS, stopAfter: () => false },
    );
    const machine = parseMachineState(state.machine)!;
    // The export's end was replayed as sleep, which keeps the last reading.
    expect(machine.last!.drive_state!.timestamp).toBe(T0 + 2 * MIN);
    expect(db.count("drives")).toBe(0);
  });

  it("E61: three charging snapshots a minute apart: one session, one sample each, energy as completion returned", async () => {
    const { state } = await replay(
      stream(
        [0, 1, 2].map((m) => snap(m, { chargingState: "Charging", chargerPower: 11, chargeEnergyAdded: m * 0.2 })),
      ),
      repo(),
      { settings: SETTINGS },
    );
    expect(state.counters).toMatchObject({ chargingProcesses: 1, charges: 3 });
    expect(db.count("charging_processes")).toBe(1);
    expect(db.count("charges")).toBe(3);
    const stored = db.row<{ charge_energy_added: number }>("SELECT charge_energy_added FROM charging_processes")!;
    expect(state.counters.energyAddedKwh).toBe(stored.charge_energy_added);
    expect(stored.charge_energy_added).toBeCloseTo(0.4, 5);
  });

  it("E62: parked at 0 and 5, then 485 and 490 min: online, asleep, online, asleep", async () => {
    await replay(stream([0, 5, 485, 490].map((m) => snap(m, { shiftState: "P" }))), repo(), { settings: SETTINGS });
    await repo().closeImportedState();
    expect(db.rows("SELECT state, start_date_at, end_date_at FROM states ORDER BY start_date_at")).toEqual([
      { state: "online", start_date_at: T0, end_date_at: T0 + 5 * MIN + 1_000 },
      { state: "asleep", start_date_at: T0 + 5 * MIN + 1_000, end_date_at: T0 + 485 * MIN },
      { state: "online", start_date_at: T0 + 485 * MIN, end_date_at: T0 + 490 * MIN + 1_000 },
      { state: "asleep", start_date_at: T0 + 490 * MIN + 1_000, end_date_at: null },
    ]);
  });

  it("E63: stopped mid-drive, stored as JSON and resumed: one drive from T0+1 to T0+4 min", async () => {
    const snapshots = [
      snap(0, { shiftState: "P", odometer: 1000 }),
      snap(1, { shiftState: "D", odometer: 1000 }),
      snap(2, { shiftState: "D", odometer: 1003 }),
      snap(3, { shiftState: "D", odometer: 1006 }),
      snap(4, { shiftState: "P", odometer: 1006 }),
    ];
    const state = await sliced(snapshots, 2);
    expect(state.counters.drives).toBe(1);
    expect(db.rows("SELECT start_date_at, end_date_at FROM drives")).toEqual([
      { start_date_at: T0 + MIN, end_date_at: T0 + 4 * MIN },
    ]);
  });

  it("M6 E49: parked a minute apart for 12 minutes: trail positions at 5 and 10; sliced at minute 7, no extra one", async () => {
    const snapshots = Array.from({ length: 13 }, (_, m) => snap(m, { shiftState: "P", sentryMode: true }));
    await replay(stream(snapshots), repo(), { settings: SETTINGS });
    const whole = db
      .rows<{ date_at: number }>("SELECT date_at FROM positions ORDER BY date_at")
      .map((p) => (p.date_at - T0) / MIN);
    // Minute 0 is the reading that brought the car online.
    expect(whole).toEqual([0, 5, 10]);

    db.close();
    db = localDb(CAR);
    await sliced(snapshots, 7);
    expect(
      db.rows<{ date_at: number }>("SELECT date_at FROM positions ORDER BY date_at").map((p) => (p.date_at - T0) / MIN),
    ).toEqual(whole);
  });

  it("M6 E49: parked, a gap replayed as sleep, back 8 hours later: the reading that brings it back is one position, not two", async () => {
    await replay(stream([0, 5, 485, 490].map((m) => snap(m, { shiftState: "P" }))), repo(), { settings: SETTINGS });
    expect(db.count("positions", "date_at = ?", T0 + 485 * MIN)).toBe(1);
  });

  it("R83: a carried state from before the rewrite (or invalid) continues from its cursor with a cold start", async () => {
    for (const carried of [{ fsm: { state: "driving", drive_id: 3 } }, { machine: { version: 99 } }]) {
      db.close();
      db = localDb(CAR);
      const resume = {
        ...carried,
        counters: {
          snapshots: 5,
          positions: 0,
          drives: 0,
          drivesDiscarded: 0,
          chargingProcesses: 0,
          charges: 0,
          states: 0,
          distanceKm: 0,
          energyAddedKwh: 0,
          firstAt: T0,
          lastAt: T0 + 4 * MIN,
        },
        nextDueAt: 0,
      } as unknown as ReplayState;
      const { state } = await replay(stream([snap(5, { shiftState: "P" }), snap(6, { shiftState: "P" })]), repo(), {
        settings: SETTINGS,
        resume,
      });
      expect(state.counters).toMatchObject({ snapshots: 7, firstAt: T0, lastAt: T0 + 6 * MIN });
      expect(db.row("SELECT state, start_date_at FROM states ORDER BY start_date_at")).toEqual({
        state: "online",
        start_date_at: T0 + 5 * MIN,
      });
      expect(parseMachineState(state.machine)).not.toBeNull();
    }
  });

  it("F3: the position count reported is the positions stored, refused duplicates left out", async () => {
    // Two sources at the same instant: the session's opening reading, then the
    // same moment reported parked and complete. Its parked position is the
    // session's start position again, which the write layer refuses (C3).
    const { state } = await replay(
      stream([
        snap(0, { shiftState: "P" }),
        snap(1, { chargingState: "Charging", chargerPower: 11, chargeEnergyAdded: 0 }),
        snap(1, { chargingState: "Complete", chargeEnergyAdded: 0 }),
        snap(2, { shiftState: "P" }),
      ]),
      repo(),
      { settings: SETTINGS },
    );
    expect(db.count("positions", "date_at = ?", T0 + MIN)).toBe(1);
    expect(state.counters.positions).toBe(db.count("positions"));
  });

  it("closes an open drive on gaps and at EOF when gapState is offline", async () => {
    const { state } = await replay(
      stream([
        snap(0, { shiftState: "P", odometer: 1000 }),
        snap(1, { shiftState: "D", odometer: 1000.5, speed: 30 }),
        snap(2, { shiftState: "D", odometer: 1002, speed: 40 }),
        // 30-minute gap while driving, then a second drive ending at EOF.
        snap(32, { shiftState: "D", odometer: 1010, speed: 50 }),
        snap(33, { shiftState: "D", odometer: 1012, speed: 50 }),
      ]),
      repo(),
      { settings: SETTINGS, gapState: "offline" },
    );
    expect(state.counters.drives).toBe(2);
    expect(db.count("drives", "end_date_at IS NULL")).toBe(0);
  });
});
