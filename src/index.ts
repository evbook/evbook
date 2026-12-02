import { app, runScheduled } from "./app";
import { toAppEnv } from "./platform/cloudflare/env";
import { ensureMigrated } from "./platform/cloudflare/migrated";

/**
 * The Cloudflare entrypoint: wrangler's `main`. The application itself lives
 * in `src/app.ts` and knows nothing about Workers; this file's whole job is to
 * export the Durable Object classes the bindings name and to hand the app an
 * `AppEnv` built from the platform's bindings.
 */

export { AuthDO } from "./do/auth";
export { VehicleDO } from "./do/vehicle";
export { ImportDO } from "./do/import";

export default {
  // The handler takes no ExecutionContext on purpose — the app awaits
  // everything it starts, so there is nothing to waitUntil.
  fetch: async (request: Request, env: Env) => {
    const appEnv = toAppEnv(env);
    await ensureMigrated(appEnv);
    return app.fetch(request, appEnv);
  },

  scheduled: async (controller: ScheduledController, env: Env) => {
    const appEnv = toAppEnv(env);
    await ensureMigrated(appEnv);
    return runScheduled(appEnv, controller.scheduledTime);
  },
} satisfies ExportedHandler<Env>;
