import { describe, expect, it } from "bun:test";
import { charging, parked, vehicleData } from "../../test/fixtures";
import { freshState, type MachineState, type Phase } from "../core/machine/state";
import type { VehicleData } from "../core/tesla/wire";
import { buildSummary } from "./carSummary";

/** The live car summary against clean-room-specs/M9. Test names carry the spec's edge-case ids. */

const SETTINGS = { suspend_min: 21, suspend_after_idle_min: 15, req_not_unlocked: false };

function stateWith(phase: Phase, last: VehicleData | null, since = 1_000): MachineState {
  return {
    ...freshState(since),
    phase,
    last,
    drive: phase === "driving" ? { id: 1, lost: 0 } : null,
    chargeId: phase === "charging" ? 1 : null,
    updateId: phase === "updating" ? 1 : null,
  };
}

const summarize = (phase: Phase, last: VehicleData | null) => buildSummary(7, stateWith(phase, last), SETTINGS);

describe("state fields", () => {
  it("E1: an online car at 63 % and 12,345 mi", () => {
    const s = summarize("online", parked({ batteryLevel: 63, odometer: 12_345 }));
    expect(s).toMatchObject({ carId: 7, state: "online", batteryLevel: 63, odometerKm: 19_867.4 });
  });

  it("E13: falling asleep: the label, and since is the moment logging was suspended", () => {
    const s = buildSummary(7, stateWith("falling_asleep", parked(), 123_456), SETTINGS);
    expect(s).toMatchObject({ state: "falling_asleep", since: 123_456 });
  });

  it("E14: a stored state change of 0 gives since null", () => {
    expect(buildSummary(7, stateWith("online", parked(), 0), SETTINGS).since).toBeNull();
  });

  it("R2: every machine state maps to its unchanged public label", () => {
    for (const phase of [
      "driving",
      "charging",
      "updating",
      "falling_asleep",
      "online",
      "asleep",
      "offline",
      "unknown",
    ] as Phase[]) {
      expect(summarize(phase, parked()).state).toBe(phase);
    }
    expect(buildSummary(7, null, SETTINGS).state).toBe("unknown");
  });
});

describe("sleep blocker", () => {
  it("E8: an online car with sentry on: M5's sentry message", () => {
    expect(summarize("online", parked({ sentryMode: true })).sleepBlocker).toContain("Sentry");
  });

  it("E9: the same reading while driving, charging or falling asleep: null", () => {
    for (const phase of ["driving", "charging", "falling_asleep"] as Phase[]) {
      expect(summarize(phase, parked({ sentryMode: true })).sleepBlocker).toBeNull();
    }
  });

  it("E10: online with nothing blocking: null", () => {
    expect(summarize("online", parked()).sleepBlocker).toBeNull();
  });

  it("R5: the car's settings decide whether unlocked blocks", () => {
    const unlocked = stateWith("online", parked({ locked: false }));
    expect(buildSummary(7, unlocked, SETTINGS).sleepBlocker).toBeNull();
    expect(buildSummary(7, unlocked, { ...SETTINGS, req_not_unlocked: true }).sleepBlocker).toMatch(/must be locked/i);
  });
});

describe("readings", () => {
  it("E2: ranges in km to 2 decimals; a missing one stays null", () => {
    const v = parked({ idealRange: 200, ratedRange: 250.5 });
    v.charge_state!.est_battery_range = null;
    expect(summarize("online", v)).toMatchObject({
      idealBatteryRangeKm: 321.87,
      ratedBatteryRangeKm: 403.14,
      estBatteryRangeKm: null,
    });
  });

  it("E3: 65 mph is 105 km/h; 0 stays 0; missing is null", () => {
    expect(summarize("online", parked({ speed: 65 })).speedKmh).toBe(105);
    expect(summarize("online", parked({ speed: 0 })).speedKmh).toBe(0);
    expect(summarize("online", parked({ speed: null })).speedKmh).toBeNull();
  });

  it("E4: doors open when any is above 0; missing ones never count", () => {
    const doors = (df: number | null, pf: number | null, dr: number | null, pr: number | null) => {
      const v = parked();
      v.vehicle_state = { ...v.vehicle_state!, df, pf, dr, pr };
      return summarize("online", v).doorsOpen;
    };
    expect(doors(0, 0, 1, 0)).toBe(true);
    expect(doors(0, 0, 0, 0)).toBe(false);
    expect(doors(null, 1, 0, 0)).toBe(true);
    expect(doors(null, null, null, null)).toBe(false);
  });

  it("E5: rt 1 opens the trunk; both 0 do not", () => {
    const v = parked();
    v.vehicle_state = { ...v.vehicle_state!, ft: 0, rt: 1 };
    expect(summarize("online", v).trunkOpen).toBe(true);
    expect(summarize("online", parked()).trunkOpen).toBe(false);
  });

  it("E6: a window at 2 is open; all 0 are not", () => {
    const v = parked();
    v.vehicle_state = { ...v.vehicle_state!, fp_window: 2 };
    expect(summarize("online", v).windowsOpen).toBe(true);
    expect(summarize("online", parked()).windowsOpen).toBe(false);
  });

  it("R9: a non-numeric position never counts as open", () => {
    const v = parked();
    (v.vehicle_state as Record<string, unknown>).df = "1";
    expect(summarize("online", v).doorsOpen).toBe(false);
  });

  it("E7: available with a version; downloading keeps the version; an empty block gives false and null", () => {
    const available = parked({ updateStatus: "available" });
    available.vehicle_state!.software_update!.version = "2026.44.1";
    expect(summarize("online", available)).toMatchObject({ updateAvailable: true, updateVersion: "2026.44.1" });
    const downloading = parked({ updateStatus: "downloading" });
    expect(summarize("online", downloading)).toMatchObject({ updateAvailable: false, updateVersion: "2024.20.1" });
    expect(summarize("online", parked())).toMatchObject({ updateAvailable: false, updateVersion: null });
  });

  it("E11: an asleep car shows its last reading's values, and no blocker", () => {
    const s = summarize("asleep", parked({ batteryLevel: 41, sentryMode: true }));
    expect(s).toMatchObject({ state: "asleep", batteryLevel: 41, sentryMode: true, sleepBlocker: null });
  });

  it("E12: no reading yet: every reading null, flags false, dataAt null, four unknown tyres", () => {
    const s = buildSummary(7, freshState(5), SETTINGS);
    expect(s).toMatchObject({
      state: "unknown",
      batteryLevel: null,
      odometerKm: null,
      speedKmh: null,
      doorsOpen: false,
      trunkOpen: false,
      windowsOpen: false,
      updateAvailable: false,
      sleepBlocker: null,
      dataAt: null,
    });
    expect(s.tyres.map((t) => t.status)).toEqual(["unknown", "unknown", "unknown", "unknown"]);
  });

  it("E16: false and 0 stay false and 0", () => {
    const s = summarize("online", parked({ locked: false, batteryLevel: 0 }));
    expect(s).toMatchObject({ locked: false, isClimateOn: false, batteryLevel: 0 });
  });

  it("E17: the kept fields come through: TPMS warning, doors, cable, route, dataAt", () => {
    const s = summarize("online", parked({ tpmsSoftWarningRl: true, doorOpen: true, at: 1_700_000_000_000 }));
    expect(s).toMatchObject({
      tpmsSoftWarningRl: true,
      tpmsSoftWarningFl: false,
      doorDfOpen: true,
      doorPfOpen: false,
      doorsOpen: true,
      connChargeCable: "IEC",
      activeRoute: null,
      dataAt: 1_700_000_000_000,
    });
  });

  it("R6: values copied as they are", () => {
    const s = summarize("charging", charging({ chargerPower: 11, chargeEnergyAdded: 3.5 }));
    expect(s).toMatchObject({
      chargingState: "Charging",
      chargerPower: 11,
      chargeEnergyAdded: 3.5,
      version: "2024.8.9 abc",
    });
  });

  it("R11, R12: every field is present, the same inputs give the same output", () => {
    const state = stateWith("online", vehicleData());
    const a = buildSummary(7, state, SETTINGS);
    const b = buildSummary(7, state, SETTINGS);
    expect(a).toEqual(b);
    for (const [key, value] of Object.entries(a)) expect([key, value]).not.toEqual([key, undefined]);
    expect(Object.keys(buildSummary(7, null, SETTINGS)).sort()).toEqual(Object.keys(a).sort());
    expect(a.provider).toBe("unknown");
  });
});
