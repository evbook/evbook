import { describe, expect, it } from "bun:test";
import { browserStorage } from "./storage";
import { readDismissal, writeDismissal } from "./updateNotice";
import { surveyShowAt } from "./telemetryPrompts";

/**
 * There is no `window` here, so touching `window.localStorage` throws — as it
 * does in a browser with site data blocked. Holding the store must not, and the
 * helpers that are handed it must treat it as empty.
 */
describe("browserStorage", () => {
  it("only reaches for localStorage when it is used", () => {
    expect(() => browserStorage.getItem("anything")).toThrow();
  });

  it("reads as empty to the helpers when storage is refused", () => {
    expect(readDismissal(browserStorage)).toBeNull();
    expect(() => writeDismissal(browserStorage, "1.0.0", 0)).not.toThrow();
    const survey = { id: "s1", minDelayMinutes: 0, maxDelayMinutes: 0 };
    expect(surveyShowAt(browserStorage, survey, 1000, 0.5)).toBeGreaterThanOrEqual(1000);
  });
});
