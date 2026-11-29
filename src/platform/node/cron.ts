import { runScheduled } from "../../app";
import type { AppEnv } from "../env";

/**
 * The Node stand-in for the wrangler cron trigger: `runScheduled` on every
 * minute boundary. Chained `setTimeout` re-aligned to the wall clock each time
 * — not `setInterval` — because the ten-minute geocoding-repair gate inside is
 * `getUTCMinutes() % 10`, and a drifting interval would skip minutes.
 */

/** How long `stop` waits for a run in flight before the caller closes the database. */
const DRAIN_TIMEOUT_MS = 10_000;

export function startCron(
  env: AppEnv,
  run: (env: AppEnv, scheduledTime: number) => Promise<void> = runScheduled,
): { stop(): Promise<void> } {
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;
  let stopped = false;

  /** Arms the timer for the first minute boundary after `after`. */
  const arm = (after: number) => {
    if (stopped) return;
    const at = (Math.floor(after / 60_000) + 1) * 60_000;
    timer = setTimeout(() => tick(at), Math.max(0, at - Date.now()));
  };

  const tick = (at: number) => {
    // From the boundary this was armed for, not the clock: a timer that fires
    // a millisecond early by the wall clock must not arm the same boundary again.
    arm(Math.max(at, Date.now()));
    if (inFlight) {
      // The Nominatim-throttled repair pass can outlive a minute; skipping a
      // beat is what the deadline slack in runScheduled exists to absorb.
      console.warn("[cron] previous run still going, skipping this minute");
      return;
    }
    // The boundary, like Cloudflare's scheduledTime, so the ten-minute gate
    // sees :10:00 even when the timer fired at :09:59.999.
    inFlight = run(env, at)
      .catch((error) => console.error("[cron] scheduled run failed:", error))
      .finally(() => {
        inFlight = null;
      });
  };

  arm(Date.now());
  return {
    /** Stops the clock and waits (bounded) for a run in flight, so the database outlives it. */
    async stop() {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (!inFlight) return;
      let drain: NodeJS.Timeout | undefined;
      await Promise.race([inFlight, new Promise((resolve) => (drain = setTimeout(resolve, DRAIN_TIMEOUT_MS)))]);
      clearTimeout(drain);
    },
  };
}
