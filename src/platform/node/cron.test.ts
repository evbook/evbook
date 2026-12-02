import { afterEach, describe, expect, it, spyOn } from "bun:test";
import type { AppEnv } from "../env";
import { startCron } from "./cron";

/** The minute clock, against a stubbed wall clock and a recording run. */

const env = {} as AppEnv;
/** A ten-minute boundary: the one the geocoding repairs run on. */
const TEN = Date.UTC(2026, 10, 29, 12, 10);

afterEach(() => {
  (Date.now as unknown as { mockRestore?: () => void }).mockRestore?.();
});

async function until(check: () => boolean, ms = 2_000): Promise<void> {
  const deadline = performance.now() + ms;
  while (!check()) {
    if (performance.now() > deadline) throw new Error("condition never came true");
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

describe("startCron", () => {
  it("runs a timer that fires a hair early by the wall clock as the boundary it was armed for, once", async () => {
    // The wall clock stands 5 ms before :10:00 when armed — and still does
    // when the timer fires, as an early timer sees it.
    spyOn(Date, "now").mockReturnValue(TEN - 5);
    const runs: string[] = [];
    const cron = startCron(env, {
      polls: async () => void runs.push("polls"),
      sweeps: async () => void runs.push("sweeps"),
    });
    await until(() => runs.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 50));
    await cron.stop();
    // :10:00, so the ten-minute sweep runs; and not armed again for the same minute.
    expect(runs).toEqual(["polls", "sweeps"]);
  });

  it("polls the cars on the next minute while a sweep is still going", async () => {
    let now = TEN - 1;
    spyOn(Date, "now").mockImplementation(() => now);
    let polls = 0;
    let sweepDone!: () => void;
    const cron = startCron(env, {
      polls: async () => void polls++,
      sweeps: () => new Promise<void>((resolve) => (sweepDone = resolve)),
    });
    // Armed for :10:00; the clock then stands just before :11:00, so the next
    // boundary follows at once instead of a real minute later.
    now = TEN + 60_000 - 1;
    await until(() => polls === 2);
    sweepDone();
    await cron.stop();
  });

  it("waits for a run in flight when stopped", async () => {
    spyOn(Date, "now").mockReturnValue(TEN - 1);
    let finish!: () => void;
    let started = false;
    const cron = startCron(env, {
      polls: () => {
        started = true;
        return new Promise<void>((resolve) => (finish = resolve));
      },
      sweeps: async () => {},
    });
    await until(() => started);

    let stopped = false;
    const stopping = cron.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(stopped).toBe(false);
    finish();
    await stopping;
    expect(stopped).toBe(true);
  });
});
