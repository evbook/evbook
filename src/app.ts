import { CRON_SLACK_MS } from "./actors/providerPoll";
import { rematchIfQueued } from "./db/geofenceMatch";
import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import { cors } from "hono/cors";
import { verifySession } from "./core/crypto";
import { authRoutes, isDevAutoLogin, SESSION_COOKIE } from "./api/auth";
import { rejectCrossSiteWrites } from "./api/crossSite";
import { isDemo } from "./api/demo";
import { securityHeaders } from "./api/securityHeaders";
import { accountRoutes, accountsForShell } from "./api/accounts";
import { carRoutes } from "./api/cars";
import { chargeRoutes } from "./api/charges";
import { documentRoutes } from "./api/documents";
import { driveRoutes } from "./api/drives";
import { geofenceRoutes } from "./api/geofences";
import { importRoutes } from "./api/imports";
import { mqttRoutes } from "./api/mqtt";
import { placeRoutes } from "./api/places";
import { settingsRoutes } from "./api/settings";
import { statsRoutes } from "./api/stats";
import { telemetryRoutes } from "./api/telemetry";
import { tripRoutes } from "./api/trips";
import { versionRoutes } from "./api/version";
import { pleosRoutes } from "./api/pleos";
import { skodaRoutes } from "./api/skoda";
import { teslaRoutes } from "./api/tesla";
import { volvoRoutes } from "./api/volvo";
import { isInternalRequest, mcpRoutes } from "./api/mcp";
import { isOAuthEnabled, requireMcp, requireOAuth } from "./api/mcpGate";
import { currentFingerprint, oauthOwnerRoutes, oauthPublicRoutes } from "./api/oauth";
import { sweepOAuth } from "./db/oauth";
import { checkForUpdate } from "./core/update";
import { forgetLoginFailures } from "./core/loginThrottle";
import { collectTelemetryStats, flushTelemetry, recordVersionMilestones, reportError } from "./core/telemetry";
import { BUDGET_PER_SWEEP, repriceStale } from "./db/pricing";
import { repairMissingAddresses } from "./db/addressRepair";
import { closeAbandonedSessions, repairDriveOrigins, repairMissingPois } from "./db/repair";
import { reconstructHiddenEvents } from "./db/hiddenEvents";
import type { AppConfig, AppEnv } from "./platform/env";
import type { SessionInfo } from "@shared/api-types";
import { mapTilesFrom } from "@shared/mapTiles";

/**
 * The whole application, provider-free: everything it needs arrives on an
 * `AppEnv`. The Cloudflare entrypoint (`src/index.ts`) and the Node one
 * (`src/platform/node/main.ts`) both serve this same app and drive the same
 * `runScheduled` clock.
 */

export const app = new Hono<{ Bindings: AppEnv }>();

// First, so every answer carries them, errors and the SPA on Node included.
app.use("*", securityHeaders);

async function isAuthenticated(env: AppEnv, req: Request): Promise<boolean> {
  if (isDemo(env)) return true;
  // An MCP tool reading through the API (src/api/mcp.ts), which checked the
  // caller's access token before making it.
  if (isInternalRequest(req)) return true;
  if (!env.APP_PASSWORD || !env.ENCRYPTION_KEY) return false;
  if (isDevAutoLogin(env, req)) return true;
  const cookie = getCookie({ req: { raw: req } } as never, SESSION_COOKIE);
  return verifySession(env.ENCRYPTION_KEY, env.APP_PASSWORD, cookie);
}

app.get("/health_check", (c) => c.json({ ok: true }));

// The MCP server and its OAuth (docs/mcp.md), all behind the `mcp` setting: with
// it off, every path below answers 404. The gates come first, so an instance
// that has not turned the feature on does not even say whether it would want a
// session. The endpoints apps call themselves take no cookie and answer any
// origin: a browser-based client needs CORS, and with no cookie there is
// nothing a foreign page could borrow.
app.use("/mcp", requireMcp);
app.use("/mcp/", requireMcp);
app.use("/oauth/*", requireOAuth);
app.use("/.well-known/*", requireOAuth);
app.use("/api/v1/oauth/*", requireOAuth);
const openCors = cors({
  origin: "*",
  allowHeaders: ["Authorization", "Content-Type", "Mcp-Protocol-Version", "Mcp-Session-Id", "Last-Event-ID"],
  exposeHeaders: ["WWW-Authenticate", "Mcp-Session-Id", "Mcp-Protocol-Version"],
  maxAge: 86_400,
});
for (const path of ["/mcp", "/mcp/", "/oauth/register", "/oauth/token", "/oauth/revoke", "/.well-known/*"])
  app.use(path, openCors);
app.route("/", oauthPublicRoutes);
// Unknown discovery or OAuth paths must answer 404 JSON rather than falling
// through to the SPA's 200 index.html (clients probe RFC 8414/OIDC fallbacks
// expecting 404). Only GET /oauth/authorize is served by the SPA.
app.all("/.well-known/*", (c) => c.json({ error: "not_found" }, 404));
app.get("/oauth/authorize", async (c) => {
  const res = await c.env.assets.fetch(c.req.raw);
  return new Response(res.body, res);
});
app.all("/oauth/*", (c) => c.json({ error: "not_found" }, 404));
app.route(
  "/",
  mcpRoutes((request, env) => Promise.resolve(app.fetch(request, env))),
);

/** The owner's map tiles for the session, if they set any (shared/mapTiles.ts). */
function ownTiles(env: AppConfig): Pick<SessionInfo, "mapTiles"> {
  const { tiles, problem } = mapTilesFrom(env.MAP_TILE_URL, env.MAP_TILE_ATTRIBUTION);
  if (problem) console.warn(`[map] ${problem}`);
  return tiles ? { mapTiles: tiles } : {};
}

/** Unauthenticated: tells the SPA which screen to show. */
app.get("/api/v1/session", async (c) => {
  if (isDemo(c.env)) {
    // The demo needs no password and no Tesla account: the shell renders
    // straight away against the fixture history.
    const info: SessionInfo = {
      authenticated: true,
      setupRequired: false,
      tesla: { signedIn: true, expiresAt: null, lastRefreshAt: null, lastError: null },
      connected: true,
      notices: [],
      demo: true,
      ...ownTiles(c.env),
    };
    return c.json(info);
  }
  const missing = (["APP_PASSWORD", "ENCRYPTION_KEY"] as const).filter((name) => !c.env[name]);
  const setupRequired = missing.length > 0;
  const authenticated = await isAuthenticated(c.env, c.req.raw);
  const accounts = authenticated ? await accountsForShell(c.env) : null;
  const info: SessionInfo = {
    authenticated,
    setupRequired,
    // The original Tesla account's status, which docs/api.md promises here.
    tesla: accounts?.session.tesla ?? null,
    connected: accounts?.connected ?? false,
    notices: accounts?.notices ?? [],
    ...(authenticated && ownTiles(c.env)),
    ...((await isOAuthEnabled(c.env)) && { mcp: true }),
    // Names only, and only while there is nothing to protect yet: the screen
    // can then give the one command for this runtime instead of both.
    ...(setupRequired && {
      setup: {
        missing,
        runtime: c.env.platform === "cloudflare" ? "cloudflare" : "server",
      },
    }),
  };
  return c.json(info);
});

// Before the session check, so a cross-site login attempt is refused as well,
// and a forged write learns nothing from a 401.
app.use("/api/*", rejectCrossSiteWrites);

// Everything else under /api requires a valid session.
app.use("/api/v1/*", async (c, next) => {
  const path = c.req.path;
  // GET /session is answered above, before this runs.
  if (path === "/api/v1/auth/login") return next();
  if (!(await isAuthenticated(c.env, c.req.raw))) return c.json({ error: "unauthorized" }, 401);
  return next();
});

app.route("/api/v1", authRoutes);
app.route("/api/v1", carRoutes);
app.route("/api/v1", accountRoutes);
app.route("/api/v1", teslaRoutes);
app.route("/api/v1", volvoRoutes);
app.route("/api/v1", skodaRoutes);
app.route("/api/v1", pleosRoutes);
app.route("/api/v1", settingsRoutes);
app.route("/api/v1", mqttRoutes);
app.route("/api/v1", driveRoutes);
app.route("/api/v1", chargeRoutes);
app.route("/api/v1", geofenceRoutes);
app.route("/api/v1", placeRoutes);
app.route("/api/v1", statsRoutes);
app.route("/api/v1", tripRoutes);
app.route("/api/v1", importRoutes);
app.route("/api/v1", documentRoutes);
app.route("/api/v1", versionRoutes);
app.route("/api/v1", telemetryRoutes);
app.route("/api/v1", oauthOwnerRoutes);

app.all("/api/*", (c) => c.json({ error: "not_found" }, 404));

/**
 * A route that threw is a crash worth hearing about — this is the server-side
 * twin of the client's window.onerror reporter, behind the same opt-in level.
 * Best-effort on purpose: the report must never turn one failure into two.
 */
app.onError(async (error, c) => {
  console.error("[app] unhandled error:", error);
  try {
    await reportError(c.env.DB, "server", {
      message: error instanceof Error ? error.message : String(error),
      stack: error instanceof Error ? error.stack : undefined,
      // The route's pattern, not the path: a path can carry ids and whatever
      // else a caller put in it.
      context: `${c.req.method} ${c.req.routePath}`,
    });
  } catch {
    // The database being the thing that failed is exactly this case.
  }
  return c.json({ error: "internal_error" }, 500);
});

// Unknown paths fall through to the SPA (the provider's asset layer serves
// index.html at every SPA route).
//
// Copied into a fresh Response: the one Workers Assets returns has immutable
// headers, and the security headers are set on whatever this hands back.
app.notFound(async (c) => {
  const res = await c.env.assets.fetch(c.req.raw);
  return new Response(res.body, res);
});

/**
 * Cron: the slow clock for the logging actors. A car parked or asleep has no
 * alarm armed — an armed alarm would keep its Durable Object resident, and
 * residency is what they bill — so its next poll is a deadline on the cars
 * row and this is what comes round to honour it. Cars in a fast loop keep a
 * deadline too, one period behind their alarm, so a lost alarm heals here.
 * (On a long-lived Node process the residency concern is moot and the same
 * clock simply runs from a timer — the deadline column costs nothing there.)
 *
 * Reading the deadlines from the database is the point: waking every actor
 * each minute just to ask whether it was due would cost more than the polling
 * does.
 */
export async function runScheduled(env: AppEnv, scheduledTime: number): Promise<void> {
  await pollCars(env);
  // Geocoding repair is a ten-minute job that happened to share the old
  // ten-minute trigger. The poll clock now runs every minute; this does not.
  if (isSweepMinute(scheduledTime)) await runSweeps(env);
}

/** Whether a run at `scheduledTime` also does the ten-minute sweeps. */
export function isSweepMinute(scheduledTime: number): boolean {
  return new Date(scheduledTime).getUTCMinutes() % 10 === 0;
}

/**
 * Each car and each sweep job stands alone: one that throws is logged and the
 * run carries on, so a broken car or a failing repair cannot starve the rest.
 * The jobs that depend on an earlier one check its cursor themselves.
 */
async function isolated(what: string, work: () => Promise<unknown>): Promise<void> {
  try {
    await work();
  } catch (error) {
    console.error(`[cron] ${what} failed:`, error);
  }
}

/** The minute's half of the cron: every car whose deadline has come round. */
export async function pollCars(env: AppEnv): Promise<void> {
  // Demo mode has no Tesla account: waking a logger would only make it fail
  // against the real API, and the fixture history needs no repair.
  if (isDemo(env)) return;
  const now = Date.now();
  const cars = await env.DB.prepare(
    "SELECT c.id, c.next_due_at, s.enabled FROM cars c JOIN car_settings s ON s.car_id = c.id",
  ).all<{ id: number; next_due_at: number | null; enabled: number }>();
  for (const row of cars.results) {
    // One car whose actor throws must not cost every car after it its poll.
    await isolated(`car ${row.id}`, async () => {
      const vehicle = env.actors.vehicle(row.id);
      if (row.enabled !== 1) {
        // Only wake a disabled car's actor if it still has a deadline to clear.
        if (row.next_due_at !== null) await vehicle.stop(row.id);
        return;
      }
      // Half a period of slack. A deadline landing just after this run would
      // otherwise wait for the next one, stretching a 60 s cadence to 120 s.
      if (row.next_due_at === null || row.next_due_at <= now + CRON_SLACK_MS) {
        await vehicle.pollDue(row.id);
      }
    });
  }
}

/**
 * At a server's start (Node), every enabled car is put back on a clock. The
 * cron only calls a car whose deadline has come round, so a car the previous
 * version left on a deadline this one would never reach, or on none, is
 * picked up here; a car still holding the previous version's state is polled
 * at once (`VehicleActor.ensureRunning`). One call per car; a car already on
 * this version's clock is left as it is.
 */
export async function resumeCars(env: AppEnv): Promise<void> {
  if (isDemo(env)) return;
  const cars = await env.DB.prepare(
    "SELECT c.id FROM cars c JOIN car_settings s ON s.car_id = c.id WHERE s.enabled = 1",
  ).all<{ id: number }>();
  for (const row of cars.results) {
    await isolated(`car ${row.id}`, () => env.actors.vehicle(row.id).ensureRunning(row.id));
  }
}

/**
 * The ten-minute half: repairs, repricing and housekeeping. Its own job, so a
 * runtime with one long-lived clock (Node) can run it beside the minute's
 * polls — paced at Nominatim's one request a second, it can outlast a minute.
 */
export async function runSweeps(env: AppEnv): Promise<void> {
  if (isDemo(env)) return;
  const now = Date.now();
  // First: a drive closed here is a drive the address pass below can then
  // resolve, and an abandoned one costs every page it appears on until it is.
  await isolated("closeAbandonedSessions", () => closeAbandonedSessions(env.DB, env.NOMINATIM_HOST));
  await isolated("repairMissingAddresses", () => repairMissingAddresses(env.DB, env.NOMINATIM_HOST));
  // After it, not beside it: both talk to Nominatim, and running them
  // concurrently would put two requests a second on a service that asks for
  // one. A place with no address at all is the worse gap, so it goes first.
  await isolated("repairMissingPois", () => repairMissingPois(env.DB, env.NOMINATIM_HOST));
  // Last, and one-off: reconstructs the missed start of drives recorded
  // before openDrive learned to. Self-terminating via its settings cursor.
  await isolated("repairDriveOrigins", () => repairDriveOrigins(env.DB, env.NOMINATIM_HOST));
  // After it, always: a gap before a drive is the origin sweep's to explain
  // first, and this one waits until that sweep is done.
  await isolated("reconstructHiddenEvents", () => reconstructHiddenEvents(env.DB));
  // A change to the places whose re-match did not finish (db/geofenceMatch.ts).
  // Before repricing: a session that moves place is queued to be priced.
  await isolated("rematchIfQueued", () => rematchIfQueued(env.DB));
  // Costs a tariff change, a moved place or the arrival of tariffs left
  // stale, a batch at a time (db/pricing.ts). After the sweep above, whose
  // reconstructed charges are priced as they are written.
  await isolated("repriceStale", () => repriceStale(env.DB, BUDGET_PER_SWEEP));
  // Failed sign-ins nobody needs to remember any more; a scan, so here
  // rather than on every wrong password (core/loginThrottle.ts).
  await isolated("forgetLoginFailures", () => forgetLoginFailures(env.DB, now));
  // Expired OAuth codes and tokens, grants from an old password, and what nothing points at any more (db/oauth.ts).
  await isolated("sweepOAuth", async () => {
    if (!(await isOAuthEnabled(env))) return;
    const fp = env.APP_PASSWORD && env.ENCRYPTION_KEY ? await currentFingerprint(env) : undefined;
    await sweepOAuth(env.DB, now, fp);
  });

  // And, at most once a day — the interval is a stamp in the database, not a
  // clause here — whether there is a newer EVBook to install. It swallows
  // its own network failures, so a GitHub that is down cannot fail the run.
  await isolated("checkForUpdate", () => checkForUpdate(env.DB, env));

  // Telemetry, only ever from here: notice an install or update, take the
  // daily statistics snapshot (its interval is a stamp too), and export the
  // outbox to the collector. All opt-in, all no-ops at the default 'off' —
  // and none of it is allowed to fail the run that polls the cars.
  try {
    await recordVersionMilestones(env.DB);
    await collectTelemetryStats(env.DB);
    await flushTelemetry(env.DB, env);
  } catch (error) {
    console.warn("[telemetry] cron pass failed:", error);
  }
}
