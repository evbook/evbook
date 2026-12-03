import { createTyreReading } from "../core/tesla/tyres";
import { createPosition } from "../core/tesla/payload";
import { handleEvent, applyEffects, type ExecutorSink, type StepFunction } from "../core/machine/executor";
import {
  creditWake,
  readFailed,
  readPolicy,
  resume,
  step,
  suspend,
  viewAsFallingAsleep,
} from "../core/machine/machine";
import { CADENCE, sleepSettings, type SleepSettings } from "../core/machine/rules";
import { LEGACY_STATE_KEY, freshState, isAwake as machineIsAwake } from "../core/machine/state";
import { trailAfterStatus, trailCheck } from "../core/machine/trail";
import { VehicleStore, type HeldEvent } from "./vehicleStore";
import {
  DATABASE_CHECK_EVERY_MS,
  FAILED_TICK_RETRY_MS,
  afterCarAsked,
  afterFailure,
  afterQuietPoll,
  carDue,
  emptyTally,
  heldOff,
  inWriteError,
  tallyingDatabase,
  type StoreTally,
  type WriteErrorRecord,
} from "./writeError";
import type { VehicleData } from "../core/tesla/wire";
import type { BufferedPosition } from "../core/bufferedPosition";
import { Repo } from "../db/repo";
import { buildSummary } from "./carSummary";
import { pollerFor } from "./pollers";
import {
  CRON_PERIOD_MS,
  CRON_SLACK_MS,
  type CarCommand,
  type CommandResult,
  type MachineState,
  type PolledCar,
  type ProviderPoller,
} from "./providerPoll";
import type { AppEnv } from "../platform/env";
import type { ActorStorage, SqlDatabase } from "../platform/ports";
import type { CarSummaryDto, Provider } from "@shared/api-types";
import { canDo, capabilitiesOf } from "@shared/capabilities";

const BUFFER_MAX_ROWS = 25;
const BUFFER_MAX_AGE_MS = 30_000;
/**
 * The longest a run of unchanged tyre readings goes without a row. A pressure
 * moves with the weather and the miles, not by the minute, so a quarter hour
 * keeps the history honest at a few thousand rows a year. A change of warning
 * or recommended pressure is written at once, whatever the clock says.
 */
const TYRE_READING_INTERVAL_MS = 15 * 60_000;

interface TyreMark {
  at: number;
  /** The warnings and recommended pressures last written, as one comparable key. */
  flags: string;
}

/**
 * Why a command the provider does not declare (`shared/capabilities.ts`) is
 * refused: a car EVBook only reads gets no commands at all, which is worth
 * saying as such rather than as a missing feature.
 */
function refusal(provider: string | null | undefined): string {
  return capabilitiesOf(provider).commands.length === 0
    ? "EVBook only reads this car; it sends it no commands"
    : "This car does not support that command";
}

/**
 * How far past an armed alarm the cron's deadline sits. Long enough that the
 * cron never races a healthy alarm loop, short enough that a lost alarm is
 * picked up in a minute or two rather than going unnoticed.
 */
const WATCHDOG_GRACE_MS = 60_000;
/**
 * Smallest move worth a write while an alarm owns the loop. Without it a 2.5 s
 * drive loop would write the deadline to D1 on every tick — the write the
 * position buffer exists to avoid.
 */
const NEXT_DUE_WRITE_SLACK_MS = 30_000;

/**
 * Whether the cron should leave a car to its alarm: one is armed, due within
 * the cron's period, and not so far overdue that it has evidently been lost.
 */
export function alarmOwnsLoop(alarm: number | null, now: number): boolean {
  return alarm !== null && alarm - now < CRON_PERIOD_MS && alarm > now - WATCHDOG_GRACE_MS;
}

/**
 * Keys the version before the state machine's rewrite kept, which nothing reads
 * any more (M6 R44, R45). Deleted with the old state. Never `buffer` or
 * `bufferStartedAt`: those hold positions not yet written.
 */
const RETIRED_KEYS = [
  LEGACY_STATE_KEY,
  "nextHeartbeatAt",
  "authCache",
  "refusedAfterRefresh",
  "breaker:apiError",
  "breaker:notFound",
  "tyreMark",
];

/** A short, stable fingerprint of a string (FNV-1a, 32 bits, hex): enough to tell a change. */
function shortFingerprint(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16);
}

/** What the poller needs to know about its car, read once per tick. */
interface CarRow {
  eid: number | null;
  vin: string;
  provider: string;
  account: string;
}

/** When to poll next after a dispatch; see `dispatch`. */
interface Pace {
  delayMs?: number;
  minDelayMs?: number;
}

/**
 * The next poll after a handled result (M6 R6, R7): the provider's pace delay
 * when the pass gave one, else the state machine's interval (15 s when it
 * stopped at its step bound), never below the poller's minimum.
 */
export function nextPollDelay(pace: Pace, machineMs: number): number {
  return Math.max(pace.minDelayMs ?? 0, pace.delayMs ?? machineMs);
}

/**
 * One instance per car: the runtime around the car's state machine. Every
 * read of the car is its provider's poller's (actors/providerPoll.ts); this
 * class runs a pass, hands what it read to the state machine, writes the
 * outcome to the database, and drives the polling loop on the alarm or the
 * cron. It names no provider.
 *
 * The state machine's read-modify-write must not interleave. The Node runtime runs one
 * call at a time, but a Durable Object only holds its input gate across
 * storage: while a tick awaits a fetch, D1 or another object, workerd will
 * deliver the next call — the cron's `pollDue` finding no alarm (workerd
 * consumes it as the handler starts) would run a second tick on top. So every
 * call that ticks or writes the state machine goes through `serially`.
 */
export class VehicleActor {
  private queue: Promise<unknown> = Promise.resolve();
  /** Number of serialised calls currently running (prevents `getSummary` racing `sync` with `commit`). */
  private serialActive = 0;
  /** Incremented whenever a serialised call starts, so an in-flight `getSummary` `sync` aborts safely. */
  private serialEpoch = 0;
  /** The actor's own storage, within the quota budgets (vehicleStore.ts). */
  private readonly store: VehicleStore;
  /** Whether the poll under way asked the car anything (for `WriteErrorRecord.nextCarReadAt`). */
  private askedCar = false;
  /** What the poll under way read from the car and is storing now: held if that fails (W3). */
  private unheld: HeldEvent | null = null;
  /** What the poll under way tried to store (W1). */
  private tally: StoreTally = emptyTally();
  /** The database, through the wrapper that tallies store attempts. */
  private readonly db: SqlDatabase;
  /** @internal Test seam: the state machine's step, which a spec may contrive (M6 E4). Production never overrides it. */
  protected machineStep: StepFunction = step;

  constructor(
    protected readonly storage: ActorStorage,
    protected readonly env: AppEnv,
  ) {
    this.store = new VehicleStore(storage);
    this.db = tallyingDatabase(env.DB, () => this.tally);
  }

  /** Run `fn` after every call queued before it has finished; a throw does not jam the queue. */
  private serially<T>(fn: () => Promise<T>): Promise<T> {
    // Each call starts by reading the small record: what this object
    // remembers is checked against storage once per call (vehicleStore.ts).
    const call = async () => {
      this.serialActive++;
      this.serialEpoch++;
      try {
        await this.store.sync();
        return await fn();
      } finally {
        this.serialActive--;
      }
    };
    const run = this.queue.then(call, call);
    this.queue = run.catch(() => {});
    return run;
  }

  private carId(): Promise<number | null> {
    return this.store.carId();
  }

  /**
   * The car's state-machine state as stored, or null when there is none to use:
   * nothing stored, another format, or the previous version's `fsm` key present
   * (M5 R80). Reads only; for the summary.
   */
  private async storedState(): Promise<MachineState | null> {
    if (await this.store.legacyPresent()) return null;
    return this.store.machine();
  }

  /** Store the machine's state (only what changed: vehicleStore.ts). */
  private storeState(state: MachineState): Promise<void> {
    return this.store.saveMachine(state);
  }

  /**
   * The car's state-machine state, starting it cold when there is none to use
   * (M5 R81, M6 R1). A cold start deletes the previous version's keys unread,
   * and writes any positions they left in the buffer before anything else
   * happens (M5 R84). Called only from serialised calls.
   */
  private async machineState(carId: number): Promise<MachineState> {
    const legacy = await this.store.legacyPresent();
    const stored = legacy ? null : await this.store.machine();
    if (stored) return stored;

    if (legacy) {
      await this.storage.delete(RETIRED_KEYS);
      this.store.legacyGone();
    }
    // A car with a past (an old state, a state this version cannot use, or a
    // timeline in the database) may be asleep right now: until its first full
    // reading it gets the two-read wake confirmation, like an asleep car. A car
    // with no past at all is read after one online status read (M6 E1).
    const past = legacy || (await this.store.hadState()) || (await this.repo(carId).hasStates());
    const state = freshState(Date.now(), { confirmWake: past, leftovers: true });
    await this.flushLeftBuffer(this.repo(carId));
    await this.storeState(state);
    return state;
  }

  /**
   * Positions a previous version left in the buffer: written, not dropped. Rows
   * that cannot be a position (no time) are the only ones let go, so one bad row
   * cannot fail every tick after an upgrade.
   */
  private async flushLeftBuffer(repo: Repo): Promise<void> {
    const buffer: unknown[] = await this.store.buffer();
    if (buffer.length === 0) return;
    const rows = buffer.filter(
      (row): row is BufferedPosition =>
        typeof row === "object" &&
        row !== null &&
        typeof (row as BufferedPosition).attrs?.date_at === "number" &&
        ((row as BufferedPosition).driveId === null || typeof (row as BufferedPosition).driveId === "number"),
    );
    await repo.insertPositions(rows);
    await this.store.emptyBuffer();
    await this.storage.delete("bufferStartedAt");
  }

  /** How the executor writes for this car: the actor's buffer for positions, its storage for the state. */
  private liveSink(carId: number, repo: Repo): ExecutorSink {
    return {
      repo,
      live: true,
      bufferPosition: (row) => this.pushBuffer(row),
      flushPositions: () => this.flushBuffer(repo, true),
      checkpoint: (state) => this.storeState(state),
      closeLeftovers: (doing) => this.closeLeftovers(carId, repo, doing),
    };
  }

  /**
   * After a cold start, close the drives, sessions and installs the previous
   * state left open that the first reading shows the car is not doing, each at
   * its own last sample (M5 R81). One the car is still doing is left to the
   * abandoned-session sweep, which closes it once the new row supersedes it.
   * While an import runs for the car nothing is touched: open rows may be the
   * import's own, and the sweep is theirs.
   */
  private async closeLeftovers(
    carId: number,
    repo: Repo,
    doing: { driving: boolean; charging: boolean; updating: boolean },
  ): Promise<void> {
    const open = { results: await repo.openRows() };
    const due = open.results.filter(
      (row) =>
        (row.kind === "drive" && !doing.driving) ||
        (row.kind === "charge" && !doing.charging) ||
        (row.kind === "update" && !doing.updating),
    );
    if (due.length === 0 || (await this.importRunning(carId))) return;
    for (const row of due) {
      if (row.kind === "drive") await repo.closeDrive(row.id);
      else if (row.kind === "charge") await repo.completeChargingProcess(row.id);
      else await repo.finishUpdate(row.id, row.version, row.start_date_at);
    }
  }

  /** Whether a history import is writing this car's rows now. Unsure counts as yes: the sweep is the safe default. */
  private async importRunning(carId: number): Promise<boolean> {
    try {
      const job = await this.env.actors.importer().status();
      return job?.phase === "importing" && job.carId === carId;
    } catch {
      return true;
    }
  }

  private repo(carId: number): Repo {
    return new Repo(this.db, carId, this.env.NOMINATIM_HOST, this.env.ELEVATION_HOST, this.env.DB);
  }

  private async carRow(carId: number): Promise<CarRow | null> {
    return this.db.prepare("SELECT eid, vin, provider, account FROM cars WHERE id = ?").bind(carId).first<CarRow>();
  }

  /** The car's poller (actors/pollers.ts); null for a provider this build does not know. */
  private poller(car: CarRow | null): ProviderPoller | null {
    return pollerFor(car?.provider, this.pollerStorage(), { ...this.env, DB: this.db });
  }

  #pollerStorage: { generation: number; storage: ActorStorage } | null = null;

  /**
   * The storage handed to pollers: the same storage, through a handle that is
   * replaced whenever the store found its storage changed behind it, so what a
   * poller keeps in memory per handle (teslaPoll.ts) is dropped with it.
   */
  private pollerStorage(): ActorStorage {
    const generation = this.store.generation;
    if (this.#pollerStorage?.generation !== generation) {
      const s = this.storage;
      const storage: ActorStorage = {
        get: ((key: string) => s.get(key)) as ActorStorage["get"],
        put: ((key: string | Record<string, unknown>, value?: unknown) =>
          typeof key === "string" ? s.put(key, value) : s.put(key)) as ActorStorage["put"],
        delete: ((key: string | string[]) => s.delete(key as string)) as ActorStorage["delete"],
        deleteAll: () => s.deleteAll(),
        list: (options) => s.list(options),
        getAlarm: () => s.getAlarm(),
        setAlarm: (at) => s.setAlarm(at),
        deleteAlarm: () => s.deleteAlarm(),
      };
      this.#pollerStorage = { generation, storage };
    }
    return this.#pollerStorage.storage;
  }

  private polledCar(carId: number, car: CarRow): PolledCar {
    return { id: carId, vin: car.vin, eid: car.eid, account: car.account };
  }

  /**
   * Idempotent: registers the car and makes sure it is on one of the clocks.
   * A schedule the previous version left (its state still stored, never
   * polled by this one) does not count: the car is polled now, and its first
   * poll starts it cold.
   */
  ensureRunning(carId: number): Promise<void> {
    return this.serially(() => this.ensureRunningNow(carId));
  }

  private async ensureRunningNow(carId: number): Promise<void> {
    await this.store.setCarId(carId);
    if (!(await this.store.legacyPresent())) {
      const armed = (await this.storage.getAlarm()) !== null;
      const due = await this.store.due();
      if (armed || due !== null) return;
    }
    await this.schedule(carId, 1_000);
  }

  /** Poll a polled provider's car now, forgetting why it stopped or waited — the owner just acted. */
  restartPolling(carId: number): Promise<void> {
    return this.serially(() => this.restartPollingNow(carId));
  }

  private async restartPollingNow(carId: number): Promise<void> {
    await this.store.setCarId(carId);
    await this.poller(await this.carRow(carId))?.restart();
    await this.store.clearError();
    await this.schedule(carId, 1_000);
  }

  /**
   * The cron's entry point: poll a car whose deadline has come round. The cron
   * reads those deadlines from D1 precisely so it does not have to wake every
   * object to ask, so this is only called when there is work to do.
   */
  pollDue(carId: number): Promise<void> {
    return this.serially(async () => {
      await this.store.setCarId(carId);
      const alarm = await this.storage.getAlarm();
      const now = Date.now();
      // A live alarm means the fast loop owns this car — driving, charging, or
      // mid-wake. The cron's deadline is only a watchdog there; do not poll
      // twice. One long overdue was lost, and this is what heals it.
      if (alarmOwnsLoop(alarm, now)) return;
      // The cron read a deadline this object has since moved: the tick it
      // queued behind (or a suspend) went onto the cron's clock — asleep,
      // suspended, a 429's back-off — and the wait is not over yet.
      // The deadline as this object last set it (the watchdog's included), else as stored.
      // Not a deadline the previous version stored: the car has not been
      // polled by this one yet, and its first poll is what replaces it.
      const due = this.store.d1Due !== undefined ? this.store.d1Due : await this.store.due();
      const held = alarm === null && due !== null && due > now + CRON_SLACK_MS;
      if (held && !(await this.store.legacyPresent())) return;
      await this.tickSafely();
    });
  }

  /**
   * Stop polling (car disabled in settings). Takes the id rather than reading
   * it back from storage: the deadline to clear lives in D1, and an object that
   * has never run — or was reset — would otherwise have no idea which row it is.
   */
  stop(carId: number): Promise<void> {
    return this.serially(async () => {
      await this.flushBuffer(this.repo(carId), true);
      await this.unschedule(carId);
    });
  }

  /**
   * Arm the next poll on whichever clock is cheaper. Below the cron's period an
   * alarm is the only thing precise enough, and the object stays resident for
   * the gap — which is correct while a car is actually driving or charging. At
   * or beyond it the deadline goes to D1 with no alarm behind it, so the object
   * is evicted and costs nothing until the cron calls back. A parked car lives
   * entirely on the second branch.
   */
  private async schedule(carId: number, delayMs: number, flush = true): Promise<void> {
    const at = Date.now() + Math.max(0, delayMs);
    if (delayMs >= CRON_PERIOD_MS) {
      // The buffer batches a loop faster than the cron. Off it, a buffered row
      // would wait for the next poll — 21 minutes for the last position before
      // a Tesla suspends. Not at the cost of the schedule: rows that cannot be
      // written now stay buffered for the next flush.
      if (flush) await this.flushBuffer(this.repo(carId), true).catch(() => {});
      await this.storage.deleteAlarm();
      await this.setNextDue(carId, at, true);
    } else {
      await this.storage.setAlarm(at);
      await this.setNextDue(carId, at + WATCHDOG_GRACE_MS, false);
    }
  }

  /**
   * Publish the deadline the cron reads. `exact` for the deadline the cron is
   * actually expected to act on; without it the write is skipped while the
   * stored value is still close enough to serve as a watchdog.
   */
  private async setNextDue(carId: number, at: number, exact: boolean): Promise<void> {
    const now = Date.now();
    const storedDue = await this.store.due();
    const written = this.store.d1Due !== undefined ? this.store.d1Due : storedDue;
    if (!exact && written !== null && Math.abs(at - written) < NEXT_DUE_WRITE_SLACK_MS) {
      if (storedDue !== null && storedDue > at) await this.store.clearDue();
      return;
    }
    // A steady minute's cadence is what the cron serves anyway: a deadline
    // already due stays due, and no row is written each minute (E5). Still
    // update if DO storage holds a stale future deadline.
    if (
      exact &&
      at - now <= CRON_PERIOD_MS &&
      written !== null &&
      written <= now &&
      (storedDue === null || storedDue <= now + CRON_SLACK_MS)
    ) {
      return;
    }
    await this.db.prepare("UPDATE cars SET next_due_at = ? WHERE id = ?").bind(at, carId).run();
    this.store.d1Due = at;
    // The watchdog behind an alarm goes to the database only — unless DO
    // storage still holds a later cron deadline that would make `pollDue`
    // skip ticks after an eviction or write error.
    if (exact) {
      await this.store.setDue(at);
    } else if (storedDue !== null && storedDue > at) {
      await this.store.clearDue();
    }
  }

  /** Off both clocks: no alarm, and nothing for the cron to pick up. */
  private async unschedule(carId: number): Promise<void> {
    await this.storage.deleteAlarm();
    await this.store.clearDue();
    await this.db.prepare("UPDATE cars SET next_due_at = NULL WHERE id = ?").bind(carId).run();
    this.store.d1Due = null;
  }

  async getSummary(): Promise<CarSummaryDto | null> {
    if (this.serialActive === 0) {
      const epoch = this.serialEpoch;
      await this.store.sync(() => this.serialActive > 0 || this.serialEpoch !== epoch);
    }
    const carId = await this.carId();
    if (carId === null) return null;
    const state = await this.storedState();
    const settings = await this.repo(carId).getCarSettings();
    const summary = buildSummary(carId, state, sleepSettings(settings));
    summary.lastFetchAt = await this.store.lastFetchAt();
    summary.lastError = await this.store.lastError();
    // In write error the card shows it steadily, even if storing it failed too (B1).
    const failures = this.store.rt.writeError;
    if (summary.lastError === null && failures && inWriteError(failures)) {
      summary.lastError = `tick failed: ${failures.message}`;
    }
    const car = await this.carRow(carId);
    const poller = this.poller(car);
    if (car) summary.provider = poller ? (car.provider as Provider) : "unknown";
    if (car && poller) {
      if (!canDo(car.provider, "sleep")) {
        // "Falling asleep" is the reducer's word for a parked car it polls less
        // often; a car EVBook cannot let sleep is simply online, with no sleep
        // to block.
        if (summary.state === "falling_asleep") summary.state = "online";
        summary.sleepBlocker = null;
      }
      await poller.summarize(summary);
    }
    summary.healthy = summary.lastError === null;
    return summary;
  }

  /**
   * Manual suspend (PUT /api/v1/cars/:id/logging/suspend): leave an idle,
   * unblocked car alone now, as the state machine would once the idle period
   * ran out (M5 R50, M6 R13–R15).
   */
  suspendLogging(): Promise<{ ok: boolean; reason?: string }> {
    return this.serially(async () => {
      const carId = await this.carId();
      if (carId === null) return { ok: false, reason: "Car is not being logged" };
      const car = await this.carRow(carId);
      if (!canDo(car?.provider, "sleep")) return { ok: false, reason: refusal(car?.provider) };

      const repo = this.repo(carId);
      const settings = sleepSettings(await repo.getCarSettings());
      const state = await this.machineState(carId);
      const answer = suspend(state, settings, Date.now());
      if (!answer.ok) return { ok: false, reason: answer.reason };
      if (!answer.changed) return { ok: true };

      // The buffer first, then the suspend position, so that it is the last on record.
      const sink = this.liveSink(carId, repo);
      await this.flushBuffer(repo, true);
      const next = await applyEffects(answer.state, answer.effects, sink);
      await this.flushBuffer(repo, true);
      await sink.checkpoint(next);
      // Minutes away: the cron's clock, with no alarm keeping the object resident.
      await this.schedule(carId, answer.nextMs);
      return { ok: true };
    });
  }

  /**
   * Undo a manual suspend (PUT /api/v1/cars/:id/logging/resume). A car falling
   * asleep goes back online and is polled within a second; any other car keeps
   * its state and has its next poll brought forward to within 10 s (M5 R51).
   */
  resumeLogging(): Promise<{ ok: boolean }> {
    return this.serially(async () => {
      const carId = await this.carId();
      if (carId === null) return { ok: false };
      const state = await this.machineState(carId);
      const now = Date.now();
      const answer = resume(state, now);
      const minDelayMs = this.poller(await this.carRow(carId))?.minDelayMs ?? 0;
      if (answer.changed) {
        await this.storeState(answer.state);
        await this.schedule(carId, Math.max(minDelayMs, answer.nextMs));
        return { ok: true };
      }
      // A resume always sets a new due time, unless an alarm is due sooner:
      // a deadline already due waits for the cron, up to a minute (F2).
      const alarm = await this.storage.getAlarm();
      const delayMs = Math.max(minDelayMs, answer.nextMs);
      if (alarm === null || alarm - now > delayMs) await this.schedule(carId, delayMs);
      return { ok: true };
    });
  }

  /**
   * User-commanded wake: the one place EVBook deliberately wakes the car rather
   * than avoiding it.
   */
  wake(): Promise<{ ok: boolean; reason?: string }> {
    return this.serially(() => this.wakeNow());
  }

  private async wakeNow(): Promise<{ ok: boolean; reason?: string }> {
    const carId = await this.carId();
    if (carId === null) return { ok: false, reason: "Car is not being logged" };
    const car = await this.carRow(carId);
    if (!canDo(car?.provider, "wake")) return { ok: false, reason: refusal(car?.provider) };
    if (await this.isAwake(carId)) return { ok: true };

    const result = await this.send(carId, car, { kind: "wake" });
    if (!result.ok) return result;

    await this.noteWakeSent(carId);
    await this.schedule(carId, 1_000);
    return { ok: true };
  }

  /** Whether the state machine already holds the car as awake, so a wake would be wasted. */
  private async isAwake(carId: number): Promise<boolean> {
    return machineIsAwake(await this.machineState(carId));
  }

  /** Tell the state machine a wake was sent on the owner's say-so: it counts as one online status read (M5 R13). */
  private async noteWakeSent(carId: number): Promise<void> {
    const state = await this.machineState(carId);
    await this.storeState(creditWake(state, Date.now()));
  }

  /** Share a destination to the car's navigation. */
  async sendDestination(text: string): Promise<{ ok: boolean; reason?: string }> {
    const destination = text.trim();
    if (!destination) return { ok: false, reason: "Destination is empty" };
    const carId = await this.carId();
    if (carId === null) return { ok: false, reason: "Car is not being logged" };
    const car = await this.carRow(carId);
    if (!canDo(car?.provider, "navigate")) return { ok: false, reason: refusal(car?.provider) };
    return this.send(carId, car, { kind: "navigate", destination });
  }

  /** Hand a declared command to the car's poller; a provider with no `send` sends nothing. */
  private async send(carId: number, car: CarRow | null, command: CarCommand): Promise<CommandResult> {
    const poller = this.poller(car);
    if (!car || !poller?.send) return { ok: false, reason: refusal(car?.provider) };
    return poller.send(this.polledCar(carId, car), command);
  }

  alarm(): Promise<void> {
    return this.serially(() => this.tickSafely());
  }

  /**
   * One poll, with the write-error rule around it (clean-room-specs/
   * _AMENDMENTS-7 W1–W4, which replaces A2, B1, C1, C2, F1 and M6 R47).
   *
   * What the poll tried to store is tallied by the database wrapper
   * (`tallyingDatabase`): a write that changed a row is a successful store
   * attempt, a write that threw a failed one, and a statement that changed
   * nothing neither. A poll whose writes failed counts one failure (three in a
   * row: write error); one that stored something resets the count; one that
   * stored nothing, a status read with nothing to record, leaves it be.
   */
  private async tickSafely(): Promise<void> {
    this.tally = emptyTally();
    this.askedCar = false;
    this.unheld = null;
    let carId: number | null = null;
    try {
      await this.store.markBuffer();
      carId = await this.carId();
      if (carId === null) return;
      await this.tick(carId);
    } catch (error) {
      await this.afterFailedTick(carId, error);
    }
  }

  /**
   * A poll threw. If one of its writes failed it counts toward write error;
   * a throw with no failed write (a read of the database, the car's storage)
   * counts neither way. Either way the event it read is held, its buffered
   * positions are dropped with it, and the next poll comes in a minute.
   */
  private async afterFailedTick(carId: number | null, error: unknown): Promise<void> {
    const tally = this.tally;
    const message = tally.message ?? (error instanceof Error ? error.message : String(error));
    await this.store.rollbackBuffer().catch(() => {});
    // A checkpointed reading resumes its remaining writes; an uncheckpointed
    // event can be replayed if a write failed or nothing was stored.
    if (this.unheld && (this.unheld.appliedNextMs !== undefined || tally.failed > 0 || tally.stored === 0)) {
      await this.store.hold(this.unheld).catch(() => {});
    }
    this.unheld = null;
    await this.store.persistHeld().catch(() => {});
    const last = await this.loadWriteFailures();
    const now = Date.now();
    let record = last;
    let retryMs = FAILED_TICK_RETRY_MS;
    if (tally.failed > 0) {
      const silenceMs = carId !== null ? await this.silenceMs(carId) : sleepSettings(null).suspend_min * 60_000;
      // A store attempt that succeeded earlier in the poll reset the count (W2).
      const before = tally.storedAtFailure > 0 ? null : last;
      ({ record, retryMs } = afterFailure(before, message, now, silenceMs, this.askedCar));
    } else if (tally.stored > 0) {
      // Something was stored, and nothing failed to be: the count starts again (W2, W4).
      record = null;
    } else if (last && inWriteError(last)) {
      record = afterQuietPoll(last, now);
      retryMs = DATABASE_CHECK_EVERY_MS;
    }
    this.store.rt.writeError = record;
    await this.store.showError(`tick failed: ${message}`).catch(() => {});
    await this.store.commit().catch(() => {});
    // Not flushing the buffer: a write that succeeds now would hide the
    // failure. The schedule can fail too (the cron's deadline is a database
    // write); then the cron keeps calling, and the record holds it off.
    if (carId !== null) await this.schedule(carId, retryMs, false).catch(() => {});
  }

  /** The falling-asleep silence for the car, `suspend_min` (21 minutes by default). */
  private async silenceMs(carId: number): Promise<number> {
    const settings = await this.repo(carId)
      .getCarSettings()
      .catch(() => null);
    return sleepSettings(settings).suspend_min * 60_000;
  }

  private async loadWriteFailures(): Promise<WriteErrorRecord | null> {
    await this.store.load().catch(() => {});
    return this.store.rt.writeError;
  }

  private async tick(carId: number): Promise<void> {
    // In write error the next probe holds even when its deadline could not be
    // written: the cron, still reading the old one, calls every minute.
    const record = await this.loadWriteFailures();
    if (heldOff(record, Date.now(), CRON_SLACK_MS)) return;

    const repo = this.repo(carId);
    const settingsRow = await repo.getCarSettings();
    if (!settingsRow.enabled) {
      await this.flushBuffer(repo, true);
      await this.unschedule(carId);
      return;
    }
    const settings = sleepSettings(settingsRow);
    const car = await this.carRow(carId);
    const poller = this.poller(car);
    if (!car || !poller) {
      // A provider this build cannot poll (a database from a newer EVBook), or
      // a car whose row is gone: read nothing, and say so.
      await this.store.showError(car ? `EVBook cannot read a ${car.provider} car` : "Car is not in the database");
      await this.schedule(carId, 6 * 60 * 60_000);
      return;
    }

    // 1. What earlier polls read and could not store, oldest first, each at
    //    its own time, asking the car nothing (W3, W4). In write error this is
    //    the store probe.
    let state = await this.machineState(carId);
    const drained = await this.drain(carId, repo, state, settings);
    state = drained.state;
    let failure = drained.failure;
    let nextMs = drained.nextMs;

    // 2. In write error with nothing held, the probe rewrites the car's own row (W3).
    const wasInError = inWriteError(record);
    if (wasInError && failure === null && this.tally.stored === 0 && (await this.store.held()).length === 0) {
      await repo.touchCar().catch((error: unknown) => (failure = error));
    }
    // The first store attempt that succeeds ends write error (W4).
    const inError = wasInError && this.tally.stored === 0;

    // 3. The car. In write error at most once per silence period, read an awake
    //    car as falling asleep (a status read, then a full read only if online);
    //    a sleeping/offline car keeps its two-read wake confirmation (R12).
    //    Back from write error, the same applies (W4).
    const now = Date.now();
    const probeView = readPolicy(state, now) === "full" ? viewAsFallingAsleep(state) : state;
    let view: MachineState | null = state;
    if (inError) view = carDue(record!, now) ? probeView : null;
    else if (wasInError) view = probeView;
    let waitMs: number | null = null;
    let pace: Pace = { minDelayMs: poller.minDelayMs };
    if (view) {
      this.askedCar = true;
      const result = await poller.pass(this.polledCar(carId, car), view);
      if (result.kind === "wait") {
        // A failed read breaks a run of online status reads (M5 R12, amendment A4).
        if (failure === null && (await this.store.held()).length === 0) {
          const reset = readFailed(state);
          if (reset !== state) await this.storeState(reset);
        }
        if (result.error !== undefined) await this.store.showError(result.error);
        waitMs = Math.max(poller.minDelayMs ?? 0, result.untilMs);
      } else {
        this.store.rt.seenAt = Date.now();
        const at = Date.now();
        const event: HeldEvent =
          result.kind === "event"
            ? { kind: "reading", data: result.data, at }
            : { kind: "status", status: result.state, at };
        if (failure !== null || (await this.store.held()).length > 0) {
          // Behind what is held, in order (W4).
          await this.store.hold(event);
        } else {
          this.unheld = event;
          const handled = await this.apply(carId, repo, state, event, settings);
          this.unheld = null;
          // Advance the buffer mark once `apply()` has committed its state, so
          // a failed flush inside `schedule()` leaves the buffered positions
          // intact for the next flush instead of rolling them back.
          await this.store.markBuffer();
          nextMs = handled.nextMs;
          // The pass's own clock started before its calls did.
          if (result.kind === "event" && result.nextAt !== undefined) {
            pace = { ...pace, delayMs: result.nextAt - Date.now() };
          }
        }
      }
    }
    await this.store.persistHeld();
    if (failure !== null) throw failure;

    // 4. The next poll; its buffer flush is part of what this poll stores.
    const delayMs = inError ? DATABASE_CHECK_EVERY_MS : (waitMs ?? nextPollDelay(pace, nextMs ?? CADENCE.steadyAsleep));
    // The deadline is the runtime's own bookkeeping, not a store attempt: if it
    // cannot be written the cron keeps calling, and the record holds it off.
    await this.schedule(carId, delayMs).catch(() => {});
    if (this.tally.failed > 0) throw new Error(this.tally.message ?? "a write failed");

    // 5. What it came to (W1, W2).
    if (this.tally.stored > 0) {
      this.store.rt.writeError = null;
      if (waitMs === null) await this.store.clearError();
    } else if (inError) {
      let next = afterQuietPoll(record!, Date.now());
      if (this.askedCar) next = afterCarAsked(next, Date.now(), settings.suspend_min * 60_000);
      this.store.rt.writeError = next;
    } else if (view && waitMs === null && (record?.count ?? 0) === 0) {
      // A pass that answered, with no failure outstanding: the card's error goes.
      await this.store.clearError();
    }
    await this.store.commit();
  }

  /**
   * Store the held events, oldest first, each at its own time. Each one's
   * positions are written with it, so a failure on a later one cannot take
   * them back. Stops at the first failure, which is returned; what was stored
   * is released from the hold.
   */
  private async drain(
    carId: number,
    repo: Repo,
    state: MachineState,
    settings: SleepSettings,
  ): Promise<{ state: MachineState; nextMs: number | null; failure: unknown }> {
    const held = await this.store.held();
    let nextMs: number | null = null;
    while (held.length > 0) {
      const event = held[0]!;
      try {
        const handled = await this.apply(carId, repo, state, event, settings, true);
        await this.store.markBuffer();
        state = handled.state;
        nextMs = handled.nextMs;
      } catch (failure) {
        await this.store.rollbackBuffer().catch(() => {});
        await this.store.markBuffer().catch(() => {});
        return { state: (await this.store.machine()) ?? state, nextMs, failure };
      }
      await this.store.release();
    }
    return { state, nextMs, failure: null };
  }

  /**
   * Hand one event to the state machine at its own time and write the
   * outcome; the caller arms the next poll.
   */
  private async apply(
    carId: number,
    repo: Repo,
    state: MachineState,
    event: HeldEvent,
    settings: SleepSettings,
    flushAll = false,
  ): Promise<{ state: MachineState; nextMs: number }> {
    const at = event.at;
    const sink = this.liveSink(carId, repo);
    // The last step's state is stored below, once, with the trail's clock and
    // the poll's bookkeeping: one write of the record per poll (E2).
    const handled =
      event.appliedNextMs === undefined
        ? await handleEvent(state, event, { now: at, settings }, sink, this.machineStep, false)
        : { state, nextMs: event.appliedNextMs, stale: false, bounded: false };
    let next = handled.state;

    try {
      if (event.kind === "reading" && !handled.stale) {
        const reading = next.last ?? event.data;
        const trail = trailCheck(next, at);
        if (trail.write) await repo.insertPositions([{ driveId: null, attrs: createPosition(reading) }]);
        next = trail.state;
        await this.maybeStoreTyreReading(repo, reading);
      } else {
        next = trailAfterStatus(next);
      }
      await this.storeState(next);
      // Flush every position on replay before releasing its event from the queue.
      await this.flushBuffer(repo, handled.bounded || flushAll);
    } catch (error) {
      if (event.kind === "reading" && !handled.stale) {
        // The machine has already applied this reading. Keep its progress even
        // when this is itself a retry and only a trail, tyre or buffer write failed.
        await this.storeState(next);
        await this.store.persistBuffer();
        await this.store.markBuffer();
        this.store.markApplied(event, handled.nextMs);
      }
      throw error;
    }
    return { state: next, nextMs: handled.nextMs };
  }

  // ---- position write buffer ----

  private pushBuffer(row: BufferedPosition): Promise<void> {
    return this.store.push(row);
  }

  /** Writes buffered positions to D1. `force` bypasses the size/age check. */
  private async flushBuffer(repo: Repo, force: boolean): Promise<void> {
    const buffer = await this.store.buffer();
    if (buffer.length === 0) return;
    const startedAt = this.store.bufferedSince() ?? 0;
    const due = force || buffer.length >= BUFFER_MAX_ROWS || Date.now() - startedAt >= BUFFER_MAX_AGE_MS;
    if (!due) {
      await this.store.persistBuffer();
      return;
    }

    await repo.insertPositions([...buffer]);
    await this.store.emptyBuffer();
  }

  /**
   * Keeps the tyre history: every snapshot already fetched carries the
   * pressures, so this costs no request of its own and runs only when the car
   * was awake to answer. Downsampled to one row per `TYRE_READING_INTERVAL_MS`,
   * except that a change in what the car warns of or recommends is written the
   * moment it is seen.
   */
  private async maybeStoreTyreReading(repo: Repo, v: VehicleData): Promise<void> {
    const reading = createTyreReading(v);
    if (!reading) return;
    const flags = JSON.stringify([
      reading.recommended_front,
      reading.recommended_rear,
      reading.soft_warning_fl,
      reading.soft_warning_fr,
      reading.soft_warning_rl,
      reading.soft_warning_rr,
      reading.hard_warning_fl,
      reading.hard_warning_fr,
      reading.hard_warning_rl,
      reading.hard_warning_rr,
    ]);
    const last = this.store.rt.tyreMark;
    const fingerprint = shortFingerprint(flags);
    const due =
      last == null ||
      last.flags !== fingerprint ||
      reading.date_at - last.at >= TYRE_READING_INTERVAL_MS ||
      // A car clock that went backwards (or a restored object) starts afresh.
      reading.date_at < last.at;
    if (!due) return;
    await repo.insertTyreReading(reading);
    // Stored with the record at the end of the poll; the flags as a short fingerprint (E3).
    this.store.rt.tyreMark = { at: reading.date_at, flags: shortFingerprint(flags) } satisfies TyreMark;
  }
}
