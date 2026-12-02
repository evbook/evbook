import { applyPending } from "../../db/migrate";
import type { AppEnv } from "../env";

/**
 * The worker's equivalent of the Node runtime's boot migrations: the first
 * event an isolate handles applies whatever the bundle carries before the app
 * sees it. Settled long before most events — a migrated database costs one
 * read here — and a failure is deliberately not cached, so the next event
 * retries instead of the isolate staying broken until eviction.
 *
 * Every entry point awaits it: the Worker's fetch and scheduled handlers, and
 * the Durable Objects' alarms, which run on their own after a deploy — a car
 * mid-drive is on a 2.5 s alarm, and would otherwise reach the new schema's
 * tables before any request had migrated it.
 */
let migrated: Promise<void> | null = null;

export function ensureMigrated(env: AppEnv): Promise<void> {
  migrated ??= applyPending(env.DB).then(
    (applied) => {
      if (applied.length > 0) console.log(`[db] applied ${applied.length} migration(s): ${applied.join(", ")}`);
    },
    (error) => {
      migrated = null;
      throw error;
    },
  );
  return migrated;
}
