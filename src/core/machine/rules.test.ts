import { describe, expect, it } from "bun:test";
import { parked } from "../../../test/fixtures";
import { DEFAULT_SLEEP_SETTINGS, chargingIntervalMs, readingAt, sleepBlocker, sleepSettings } from "./rules";

/** The reading tests and fixed numbers of clean-room-specs/M5. */

describe("charging cadence (R10)", () => {
  it("E27: unknown or 0 kW → 5 s; 120 kW → 5 s; 30 kW → 8 s; 20 kW → 13 s; 7 kW → 20 s", () => {
    expect(chargingIntervalMs(null)).toBe(5_000);
    expect(chargingIntervalMs(undefined)).toBe(5_000);
    expect(chargingIntervalMs(0)).toBe(5_000);
    expect(chargingIntervalMs(-3)).toBe(5_000);
    expect(chargingIntervalMs(120)).toBe(5_000);
    expect(chargingIntervalMs(30)).toBe(8_000);
    expect(chargingIntervalMs(20)).toBe(13_000);
    expect(chargingIntervalMs(7)).toBe(20_000);
  });
});

describe("sleep blockers (R31, R32)", () => {
  const settings = DEFAULT_SLEEP_SETTINGS;

  it("E40: an update downloading at 70 % blocks; at 100 % it does not", () => {
    expect(sleepBlocker(parked({ updateStatus: "downloading", downloadPerc: 70 }), settings)?.code).toBe(
      "updateDownloading",
    );
    expect(sleepBlocker(parked({ updateStatus: "downloading", downloadPerc: 100 }), settings)).toBeNull();
  });

  it("E41: a door open with sentry on reports one blocker, the same every time", () => {
    const reading = parked({ doorOpen: true, sentryMode: true });
    const first = sleepBlocker(reading, settings);
    expect(first).not.toBeNull();
    for (let i = 0; i < 5; i++) expect(sleepBlocker(reading, settings)).toEqual(first);
  });

  it("names each cause in plain words", () => {
    const message = (overrides: Parameters<typeof parked>[0], s = settings) =>
      sleepBlocker(parked(overrides), s)?.message;
    expect(message({ sentryMode: true })).toContain("Sentry");
    expect(message({ isUserPresent: true })).toMatch(/driver/i);
    expect(message({ doorOpen: true })).toMatch(/door/i);
    expect(message({ trunkOpen: true })).toMatch(/trunk/i);
    expect(message({ climateKeeperMode: "dog" })).toMatch(/dog/i);
    expect(message({ isPreconditioning: true })).toMatch(/precondition/i);
    expect(message({ power: 0.5 })).toMatch(/power/i);
    expect(message({ locked: false }, { ...settings, req_not_unlocked: true })).toMatch(/must be locked/i);
  });

  it("missing fields never block; one open door in a partial set does", () => {
    const bare = parked();
    bare.vehicle_state = null;
    bare.climate_state = null;
    bare.drive_state!.power = null;
    expect(sleepBlocker(bare, { ...settings, req_not_unlocked: true })).toBeNull();
    const partial = parked();
    partial.vehicle_state = { ...partial.vehicle_state!, df: null, pf: undefined, dr: 1 };
    expect(sleepBlocker(partial, settings)?.code).toBe("doorAjar");
  });

  it("only 'unlocked' is not activity", () => {
    expect(sleepBlocker(parked({ locked: false }), { ...settings, req_not_unlocked: true })?.activity).toBe(false);
    expect(sleepBlocker(parked({ sentryMode: true }), settings)?.activity).toBe(true);
  });
});

describe("settings and reading time", () => {
  it("R91: a car with no settings row behaves as 21 / 15 / unlocked allowed", () => {
    expect(sleepSettings(null)).toEqual(DEFAULT_SLEEP_SETTINGS);
    expect(sleepSettings({ suspend_min: 30, suspend_after_idle_min: 20, req_not_unlocked: 1 })).toEqual({
      suspend_min: 30,
      suspend_after_idle_min: 20,
      req_not_unlocked: true,
    });
  });

  it("a reading's own time: drive state, else vehicle state, else now", () => {
    const v = parked({ at: 5 });
    expect(readingAt(v, 99)).toBe(5);
    v.drive_state!.timestamp = null;
    v.vehicle_state!.timestamp = 7;
    expect(readingAt(v, 99)).toBe(7);
    v.vehicle_state!.timestamp = null;
    expect(readingAt(v, 99)).toBe(99);
  });
});
