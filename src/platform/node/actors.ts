import type { DatabaseSync, StatementSync } from "node:sqlite";
import { AuthActor } from "../../actors/auth";
import { PLEOS_ACCOUNT_PREFIX, PleosAuthActor } from "../../actors/pleosAuth";
import { VOLVO_ACCOUNT, VolvoAuthActor } from "../../actors/volvoAuth";
import { ImportActor } from "../../actors/import";
import { VehicleActor } from "../../actors/vehicle";
import type { AppEnv } from "../env";
import type { Actors, ActorStorage, AuthHandle, ImportHandle, PleosHandle, VehicleHandle, VolvoHandle } from "../ports";

/**
 * The in-process actor runtime: what Durable Objects provide on Cloudflare,
 * rebuilt on one Node process from three parts.
 *
 *   - Serialization: every handle call and every alarm firing goes through the
 *     actor's promise-chain mutex, so no two run at once — the guarantee the
 *     vehicle FSM's read-modify-write and the import cursor depend on. Coarser
 *     than workerd's input gates (whole call, not gaps between awaits), which
 *     is strictly safer.
 *   - Storage: `actor_kv` in the same SQLite file as the application data.
 *     JSON values as TEXT, `Uint8Array` values (the import's upload chunks) as
 *     BLOB. These tables are bootstrap DDL, not migrations — they are this
 *     runtime's furniture, and don't belong in a D1 deployment.
 *   - Alarms: `actor_alarms` plus one armed `setTimeout` per actor. The row is
 *     what survives a restart — `recoverAlarms()` re-arms from it at boot, and
 *     it outlives the handler run (consumed only on completion), which is what
 *     lets a half-done import carry on after a redeploy or a crash mid-tick.
 *     A handler that throws without rescheduling is retried with a backoff,
 *     approximating workerd.
 *
 * Actors are created lazily and never evicted: their state lives in storage,
 * so a resident instance is a small object and a mutex.
 */

const BOOTSTRAP = `
CREATE TABLE IF NOT EXISTS actor_kv (
  actor TEXT NOT NULL,
  key   TEXT NOT NULL,
  kind  TEXT NOT NULL CHECK (kind IN ('json','bytes')),
  value BLOB NOT NULL,
  PRIMARY KEY (actor, key)
) WITHOUT ROWID;
CREATE TABLE IF NOT EXISTS actor_alarms (
  actor        TEXT PRIMARY KEY,
  scheduled_at INTEGER NOT NULL
);
`;

/** How long `shutdown` waits for in-flight actor work before giving up. */
const DRAIN_TIMEOUT_MS = 10_000;

/**
 * Backoff before re-running an alarm handler that threw, like workerd's retry:
 * doubling from the first, up to the cap. Workerd gives up after a handful of
 * tries; a self-hosted server keeps trying — hourly — rather than leave a car
 * unpolled until someone restarts it.
 */
const ALARM_RETRY_MS = 30_000;
const ALARM_RETRY_MAX_MS = 60 * 60_000;

/** The wait before retrying an alarm whose handler has now thrown `failures` times in a row. */
export function alarmRetryMs(failures: number): number {
  return Math.min(ALARM_RETRY_MAX_MS, ALARM_RETRY_MS * 2 ** Math.max(0, failures - 1));
}

/** setTimeout's ceiling (2^31 - 1 ms, ~24.8 days); a longer delay fires at once. */
const MAX_TIMER_MS = 2_147_483_647;

export interface NodeActors extends Actors {
  /** Re-arms timers from `actor_alarms`; call once at boot, after migrations. */
  recoverAlarms(): void;
  /** Stops arming timers and waits (bounded) for in-flight calls to finish. */
  shutdown(): Promise<void>;
}

/** Test seam: the runtime's serialization/alarm/storage plumbing under probes. */
export type ActorFactory = (key: string, storage: ActorStorage, env: AppEnv) => { alarm(): Promise<void> };

export function createNodeActors(
  sqlite: DatabaseSync,
  env: AppEnv,
  options: { createActor?: ActorFactory } = {},
): NodeActors {
  sqlite.exec(BOOTSTRAP);
  const runtime = new Runtime(sqlite, env, options.createActor);
  return {
    auth: (account = "default") => runtime.handle(`auth:${account}`, AUTH_METHODS),
    volvo: () => runtime.handle(`auth:${VOLVO_ACCOUNT}`, VOLVO_METHODS),
    pleos: (account: string) => runtime.handle(`auth:${account}`, PLEOS_METHODS),
    vehicle: (carId: number) => runtime.handle(`vehicle:car:${carId}`, VEHICLE_METHODS),
    importer: () => runtime.handle("import:default", IMPORT_METHODS),
    recoverAlarms: () => runtime.recoverAlarms(),
    shutdown: () => runtime.shutdown(),
  };
}

/**
 * Every method of a handle (ports.ts), by name. A `Record` over the handle's
 * keys, so a method added to the port and not listed here fails to compile
 * instead of being missing from the handle at run time.
 */
type Methods<H> = Record<keyof H, true>;

const AUTH_METHODS: Methods<AuthHandle> = {
  signIn: true,
  signOut: true,
  status: true,
  getAccessToken: true,
  getAccessContext: true,
  getApiHost: true,
  forceRefresh: true,
};
const VOLVO_METHODS: Methods<VolvoHandle> = {
  status: true,
  setCredentials: true,
  clearCredentials: true,
  beginAuthorization: true,
  completeAuthorization: true,
  getAccessContext: true,
  forceRefresh: true,
  disconnect: true,
};
const PLEOS_METHODS: Methods<PleosHandle> = { token: true, adopt: true, forget: true };
const VEHICLE_METHODS: Methods<VehicleHandle> = {
  ensureRunning: true,
  restartPolling: true,
  pollDue: true,
  stop: true,
  getSummary: true,
  suspendLogging: true,
  resumeLogging: true,
  wake: true,
  sendDestination: true,
};
const IMPORT_METHODS: Methods<ImportHandle> = {
  begin: true,
  append: true,
  uploadedBytes: true,
  start: true,
  status: true,
  cancel: true,
  resume: true,
  discard: true,
};

function defaultActor(key: string, storage: ActorStorage, env: AppEnv): { alarm(): Promise<void> } {
  if (key === `auth:${VOLVO_ACCOUNT}`) return new VolvoAuthActor(storage, env);
  if (key.startsWith(`auth:${PLEOS_ACCOUNT_PREFIX}`)) return new PleosAuthActor(storage, env);
  if (key.startsWith("auth:")) return new AuthActor(storage, env);
  if (key === "import:default") return new ImportActor(storage, env);
  if (key.startsWith("vehicle:")) return new VehicleActor(storage, env);
  throw new Error(`unknown actor key: ${key}`);
}

class Host {
  /** The mutex: the resolved tail of everything this actor has been asked to do. */
  private tail: Promise<unknown> = Promise.resolve();
  timer: NodeJS.Timeout | null = null;
  /** Bumped by every setAlarm/deleteAlarm, so `fire` can tell whether the handler touched the alarm. */
  alarmWrites = 0;
  /** Alarm handlers in a row that threw, for the retry's backoff. */
  alarmFailures = 0;
  readonly actor: { alarm(): Promise<void> };

  constructor(
    readonly key: string,
    runtime: Runtime,
  ) {
    const storage = new SqliteActorStorage(key, runtime, this);
    this.actor = (runtime.createActor ?? defaultActor)(key, storage, runtime.env);
  }

  enqueue<R>(fn: () => Promise<R>): Promise<R> {
    const result = this.tail.then(fn);
    // The chain must survive a rejection; the caller still sees it via `result`.
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** The tail at this moment, for a bounded drain at shutdown. */
  settled(): Promise<unknown> {
    return this.tail;
  }
}

class Runtime {
  private readonly hosts = new Map<string, Host>();
  private readonly handles = new Map<string, object>();
  /** Every statement this runtime runs, prepared once: a handful of fixed SQL strings, run on every storage call. */
  private readonly statements = new Map<string, StatementSync>();
  private draining = false;

  constructor(
    readonly sqlite: DatabaseSync,
    readonly env: AppEnv,
    readonly createActor?: ActorFactory,
  ) {}

  prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (!statement) {
      statement = this.sqlite.prepare(sql);
      this.statements.set(sql, statement);
    }
    return statement;
  }

  host(key: string): Host {
    let host = this.hosts.get(key);
    if (!host) {
      host = new Host(key, this);
      this.hosts.set(key, host);
    }
    return host;
  }

  /**
   * One memoized handle per actor: each method call runs through the mutex.
   * Only the cast is unchecked: that the actor behind `key` has the methods,
   * which `defaultActor` decides by the same key.
   */
  handle<H>(key: string, methods: Methods<H>): H {
    let handle = this.handles.get(key);
    if (!handle) {
      const host = this.host(key);
      const actor = host.actor as unknown as Record<string, (...args: unknown[]) => Promise<unknown>>;
      const wrapped: Record<string, (...args: unknown[]) => Promise<unknown>> = {};
      for (const method of Object.keys(methods)) {
        wrapped[method] = (...args: unknown[]) => host.enqueue(() => actor[method]!(...args));
      }
      handle = wrapped;
      this.handles.set(key, handle);
    }
    return handle as H;
  }

  armTimer(host: Host, scheduledAt: number): void {
    if (host.timer) clearTimeout(host.timer);
    if (this.draining) return;
    // Clamped: a far-off alarm wakes early, and `fire` re-arms it for the rest.
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, scheduledAt - Date.now()));
    // Referenced on purpose: an armed alarm (an import slice, a token refresh)
    // is work the process must stay alive for on an otherwise idle server.
    host.timer = setTimeout(() => this.fire(host), delay);
  }

  private fire(host: Host): void {
    host.timer = null;
    void host.enqueue(async () => {
      const row = this.prepare("SELECT scheduled_at FROM actor_alarms WHERE actor = ?").get(host.key) as
        { scheduled_at: number } | undefined;
      if (!row) return; // deleted while this was queued behind another call
      if (row.scheduled_at > Date.now()) {
        // Moved while this was queued, or a far-off alarm's clamped timer:
        // fire when it actually falls due, never early, as workerd does.
        this.armTimer(host, row.scheduled_at);
        return;
      }
      // The row stays while the handler runs and is consumed only afterwards,
      // and only if the handler left it untouched. That persistence is the
      // crash story: a process killed mid-handler still has the row, so
      // recoverAlarms() re-runs the tick at the next boot — the same replay a
      // Durable Object gets from workerd retrying a killed alarm. (Handlers
      // must not read getAlarm() and expect null — see the port contract.)
      // Whether the handler set or deleted the alarm is counted, not read off
      // the row: one that re-arms for the very same millisecond leaves the
      // row looking untouched.
      const writes = host.alarmWrites;
      try {
        await host.actor.alarm();
        host.alarmFailures = 0;
        if (host.alarmWrites === writes) {
          this.prepare("DELETE FROM actor_alarms WHERE actor = ?").run(host.key);
        }
      } catch (error) {
        console.error(`[actors] ${host.key} alarm failed:`, error);
        // The handler blew up before rescheduling anything: retry the way
        // workerd would, with a short backoff. If it managed to re-arm (the
        // auth and import actors schedule their own retries), leave that be.
        host.alarmFailures++;
        if (host.alarmWrites === writes) this.armTimer(host, Date.now() + alarmRetryMs(host.alarmFailures));
      }
    });
  }

  recoverAlarms(): void {
    const rows = this.sqlite.prepare("SELECT actor, scheduled_at FROM actor_alarms").all() as {
      actor: string;
      scheduled_at: number;
    }[];
    for (const row of rows) this.armTimer(this.host(row.actor), row.scheduled_at);
  }

  async shutdown(): Promise<void> {
    this.draining = true;
    for (const host of this.hosts.values()) {
      if (host.timer) clearTimeout(host.timer);
      host.timer = null;
    }
    const drains = [...this.hosts.values()].map((host) => host.settled());
    let timeout: NodeJS.Timeout | undefined;
    await Promise.race([
      Promise.all(drains),
      new Promise((resolve) => (timeout = setTimeout(resolve, DRAIN_TIMEOUT_MS))),
    ]);
    // Or it holds the process open for the full ten seconds after a quick drain.
    clearTimeout(timeout);
  }
}

/**
 * `ActorStorage` over the `actor_kv` / `actor_alarms` tables. Methods are
 * async in signature and synchronous inside — under the actor mutex that makes
 * every read-modify-write trivially atomic, and a multi-key `put` never
 * interleaves with anything. A multi-key write also runs in a savepoint, so one
 * that fails part-way leaves none of its keys written, as on Cloudflare.
 *
 * Values round-trip through JSON rather than the structured clone Durable
 * Objects use. The difference (dropped `undefined` properties, no Map/Set/Date)
 * is inert here: everything the actors store is plain data with `??` defaults
 * at every read.
 */
class SqliteActorStorage implements ActorStorage {
  constructor(
    private readonly key: string,
    private readonly runtime: Runtime,
    private readonly host: Host,
  ) {}

  private get sqlite(): DatabaseSync {
    return this.runtime.sqlite;
  }

  private prepare(sql: string): StatementSync {
    return this.runtime.prepare(sql);
  }

  async get<T = unknown>(key: string): Promise<T | undefined> {
    const row = this.prepare("SELECT kind, value FROM actor_kv WHERE actor = ? AND key = ?").get(this.key, key) as
      { kind: string; value: unknown } | undefined;
    return row === undefined ? undefined : (decode(row) as T);
  }

  put<T>(key: string, value: T): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  async put(keyOrEntries: string | Record<string, unknown>, value?: unknown): Promise<void> {
    const upsert = this.prepare(
      "INSERT INTO actor_kv (actor, key, kind, value) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT (actor, key) DO UPDATE SET kind = excluded.kind, value = excluded.value",
    );
    const remove = this.prepare("DELETE FROM actor_kv WHERE actor = ? AND key = ?");
    const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
    this.atomically(() => {
      for (const [key, entry] of Object.entries(entries)) {
        if (entry instanceof Uint8Array) upsert.run(this.key, key, "bytes", entry);
        // JSON has no undefined, and the column no NULL: storing it reads back
        // as undefined, which is what a missing key reads as.
        else if (entry === undefined) remove.run(this.key, key);
        else upsert.run(this.key, key, "json", JSON.stringify(entry));
      }
    });
  }

  delete(key: string): Promise<boolean>;
  delete(keys: string[]): Promise<number>;
  async delete(keyOrKeys: string | string[]): Promise<boolean | number> {
    const remove = this.prepare("DELETE FROM actor_kv WHERE actor = ? AND key = ?");
    if (typeof keyOrKeys === "string") return remove.run(this.key, keyOrKeys).changes > 0;
    let removed = 0;
    this.atomically(() => {
      for (const key of keyOrKeys) removed += Number(remove.run(this.key, key).changes);
    });
    return removed;
  }

  private atomically(write: () => void): void {
    this.sqlite.exec("SAVEPOINT actor_storage");
    try {
      write();
      this.sqlite.exec("RELEASE actor_storage");
    } catch (error) {
      this.sqlite.exec("ROLLBACK TO actor_storage; RELEASE actor_storage");
      throw error;
    }
  }

  /** Key-value pairs only — like Cloudflare's, this does NOT clear the alarm. */
  async deleteAll(): Promise<void> {
    this.prepare("DELETE FROM actor_kv WHERE actor = ?").run(this.key);
  }

  async list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>> {
    const rows = this.prepare(
      "SELECT key, kind, value FROM actor_kv WHERE actor = ? AND substr(key, 1, length(?)) = ? ORDER BY key",
    ).all(this.key, options.prefix, options.prefix) as { key: string; kind: string; value: unknown }[];
    return new Map(rows.map((row) => [row.key, decode(row) as T]));
  }

  async getAlarm(): Promise<number | null> {
    const row = this.prepare("SELECT scheduled_at FROM actor_alarms WHERE actor = ?").get(this.key) as
      { scheduled_at: number } | undefined;
    return row?.scheduled_at ?? null;
  }

  async setAlarm(scheduledTime: number): Promise<void> {
    this.prepare(
      "INSERT INTO actor_alarms (actor, scheduled_at) VALUES (?, ?) " +
        "ON CONFLICT (actor) DO UPDATE SET scheduled_at = excluded.scheduled_at",
    ).run(this.key, scheduledTime);
    this.host.alarmWrites++;
    this.runtime.armTimer(this.host, scheduledTime);
  }

  async deleteAlarm(): Promise<void> {
    this.prepare("DELETE FROM actor_alarms WHERE actor = ?").run(this.key);
    this.host.alarmWrites++;
    if (this.host.timer) {
      clearTimeout(this.host.timer);
      this.host.timer = null;
    }
  }
}

function decode(row: { kind: string; value: unknown }): unknown {
  if (row.kind === "bytes") {
    const value = row.value as Uint8Array;
    return value instanceof Uint8Array ? value : new Uint8Array(value as ArrayBuffer);
  }
  return JSON.parse(String(row.value));
}
