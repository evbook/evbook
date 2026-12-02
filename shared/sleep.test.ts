import { describe, expect, it } from "bun:test";
import {
  IDLE_MINUTES_RANGE,
  IDLE_MINUTE_CHOICES,
  SILENCE_MINUTES_RANGE,
  SILENCE_MINUTE_CHOICES,
  withinMinutes,
} from "./sleep";

describe("sleep settings choices", () => {
  it("offer only values the API accepts, the defaults and 20 included", () => {
    expect(IDLE_MINUTE_CHOICES.every((m) => withinMinutes(IDLE_MINUTES_RANGE, m))).toBe(true);
    expect(SILENCE_MINUTE_CHOICES.every((m) => withinMinutes(SILENCE_MINUTES_RANGE, m))).toBe(true);
    expect(IDLE_MINUTE_CHOICES).toContain(15);
    expect(IDLE_MINUTE_CHOICES).toContain(20);
    expect(SILENCE_MINUTE_CHOICES).toContain(21);
    expect(withinMinutes(SILENCE_MINUTES_RANGE, 11)).toBe(false);
  });
});
