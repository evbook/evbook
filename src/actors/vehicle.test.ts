import { describe, expect, it } from "bun:test";
import { alarmOwnsLoop } from "./vehicle";

describe("alarmOwnsLoop", () => {
  const now = 1_700_000_000_000;

  it("leaves a car to an alarm due within the cron's period", () => {
    expect(alarmOwnsLoop(now + 2_500, now)).toBe(true);
    expect(alarmOwnsLoop(now - 5_000, now)).toBe(true); // firing about now
  });

  it("polls a car with no alarm, or one the cron is cheaper for", () => {
    expect(alarmOwnsLoop(null, now)).toBe(false);
    expect(alarmOwnsLoop(now + 5 * 60_000, now)).toBe(false);
  });

  it("heals an alarm long overdue: it was lost, and nothing else will poll the car", () => {
    expect(alarmOwnsLoop(now - 10 * 60_000, now)).toBe(false);
  });
});
