import { isSweepMinute, pollCars, runSweeps } from "../../app";
import type { AppEnv } from "../env";

/**
 * The Node stand-in for the wrangler cron trigger: the cars' polls on every
 * minute boundary, and the ten-minute sweeps on every tenth. Chained
 * `setTimeout` re-aligned to the wall clock each time — not `setInterval` —
 * because the sweeps' gate is `getUTCMinutes() % 10`, and a drifting interval
 * would skip minutes.
 *
 * The two are separate jobs, each with its own run in flight. A sweep paced at
 * Nominatim's one request a second can outlast a minute; sharing one flag with
 * the polls, it held up every car on the cron's clock until it was done.
 * (Cloudflare runs each minute's trigger on its own anyway.)
 */

/** How long `stop` waits for runs in flight before the caller closes the database. */
const DRAIN_TIMEOUT_MS = 10_000;

export interface CronJobs {
  polls(env: AppEnv): Promise<void>;
  sweeps(env: AppEnv): Promise<void>;
}

export function startCron(
  env: AppEnv,
  jobs: CronJobs = { polls: pollCars, sweeps: runSweeps },
): {
  stop(): Promise<void>;
} {
  let timer: NodeJS.Timeout | null = null;
  const inFlight: Partial<Record<keyof CronJobs, Promise<void>>> = {};
  let stopped = false;

  /** Arms the timer for the first minute boundary after `after`. */
  const arm = (after: number) => {
    if (stopped) return;
    const at = (Math.floor(after / 60_000) + 1) * 60_000;
    timer = setTimeout(() => tick(at), Math.max(0, at - Date.now()));
  };

  const start = (job: keyof CronJobs) => {
    if (inFlight[job]) {
      // Skipping a beat is what the deadline slack in pollCars exists to absorb.
      console.warn(`[cron] previous ${job} still going, skipping this one`);
      return;
    }
    inFlight[job] = jobs[job](env)
      .catch((error) => console.error(`[cron] ${job} failed:`, error))
      .finally(() => {
        delete inFlight[job];
      });
  };

  const tick = (at: number) => {
    // From the boundary this was armed for, not the clock: a timer that fires
    // a millisecond early by the wall clock must not arm the same boundary again.
    arm(Math.max(at, Date.now()));
    start("polls");
    // The boundary, like Cloudflare's scheduledTime, so the ten-minute gate
    // sees :10:00 even when the timer fired at :09:59.999.
    if (isSweepMinute(at)) start("sweeps");
  };

  arm(Date.now());
  return {
    /** Stops the clock and waits (bounded) for runs in flight, so the database outlives them. */
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      const running = Object.values(inFlight);
      if (running.length === 0) return;
      let drain: NodeJS.Timeout | undefined;
      await Promise.race([
        Promise.all(running),
        new Promise((resolve) => (drain = setTimeout(resolve, DRAIN_TIMEOUT_MS))),
      ]);
      clearTimeout(drain);
    },
  };
}
