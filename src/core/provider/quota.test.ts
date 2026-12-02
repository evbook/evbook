import { describe, expect, it } from "bun:test";
import { budgetWaitMs, prune } from "./quota";

const MIN = 60_000;
const NOW = 10_000_000;

describe("the rolling hour", () => {
  it("forgets sends older than an hour, and keeps the rest oldest first", () => {
    expect(prune([NOW, NOW - 61 * MIN, NOW - 59 * MIN], NOW)).toEqual([NOW - 59 * MIN, NOW]);
  });

  it("lets a request through while there is room", () => {
    expect(budgetWaitMs([], NOW, 3)).toBe(0);
    expect(budgetWaitMs([NOW - MIN, NOW - 2 * MIN], NOW, 3)).toBe(0);
  });

  it("waits for the oldest send to leave the window once the hour is full", () => {
    const sent = [NOW - 50 * MIN, NOW - 40 * MIN, NOW - 30 * MIN];
    expect(budgetWaitMs(sent, NOW, 3)).toBe(10 * MIN);
  });

  it("waits for as many to leave as the batch needs", () => {
    const sent = [NOW - 50 * MIN, NOW - 40 * MIN, NOW - 30 * MIN];
    expect(budgetWaitMs(sent, NOW, 4, 2)).toBe(10 * MIN);
    expect(budgetWaitMs(sent, NOW, 4, 3)).toBe(20 * MIN);
    // More than the cap at once never fits: a whole hour.
    expect(budgetWaitMs([], NOW, 2, 3)).toBe(60 * MIN);
  });
});
