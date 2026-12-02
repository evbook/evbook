import { describe, expect, it } from "bun:test";
import { alarmOwnsLoop, nextPollDelay } from "./vehicle";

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

describe("nextPollDelay (clean-room-specs/M6 R6, R7)", () => {
  it("E5: a pass paced 10 minutes ahead waits that long whatever the machine said, never under the poller's minimum", () => {
    expect(nextPollDelay({ delayMs: 10 * 60_000, minDelayMs: 60_000 }, 2_500)).toBe(10 * 60_000);
    expect(nextPollDelay({ delayMs: 5_000, minDelayMs: 60_000 }, 2_500)).toBe(60_000);
  });

  it("without a pace the machine's interval stands, floored by the minimum", () => {
    expect(nextPollDelay({ minDelayMs: 0 }, 2_500)).toBe(2_500);
    expect(nextPollDelay({ minDelayMs: 60_000 }, 15_000)).toBe(60_000);
  });
});
