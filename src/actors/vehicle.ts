import { createTyreReading } from "../core/tesla/tyres";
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
  type PassResult,
  type PolledCar,
  type ProviderPoller,
} from "./providerPoll";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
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

  constructor(
    protected readonly storage: ActorStorage,
    protected readonly env: AppEnv,
  ) {}

  /** Run `fn` after every call queued before it has finished; a throw does not jam the queue. */
  private serially<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => {});
    return run;
  }

  private async carId(): Promise<number | null> {
    return (await this.storage.get<number>("carId")) ?? null;
  }

  /** The car's state-machine state, as this actor stores it. */
  private machineState(): Promise<MachineState> {
    throw new Error("clean-room: not implemented");
  }

  private repo(carId: number): Repo {
    return new Repo(this.env.DB, carId, this.env.NOMINATIM_HOST, this.env.ELEVATION_HOST);
  }

  private async carRow(carId: number): Promise<CarRow | null> {
    return this.env.DB.prepare("SELECT eid, vin, provider, account FROM cars WHERE id = ?").bind(carId).first<CarRow>();
  }

  /** The car's poller (actors/pollers.ts); null for a provider this build does not know. */
  private poller(car: CarRow | null): ProviderPoller | null {
    return pollerFor(car?.provider, this.storage, this.env);
  }

  private polledCar(carId: number, car: CarRow): PolledCar {
    return { id: carId, vin: car.vin, eid: car.eid, account: car.account };
  }

  /** Idempotent: registers the car and makes sure it is on one of the clocks. */
  ensureRunning(carId: number): Promise<void> {
    return this.serially(() => this.ensureRunningNow(carId));
  }

  private async ensureRunningNow(carId: number): Promise<void> {
    await this.storage.put("carId", carId);
    const armed = (await this.storage.getAlarm()) !== null;
    const due = await this.storage.get<number>("nextDueAt");
    if (armed || due !== undefined) return;
    await this.schedule(carId, 1_000);
  }

  /** Poll a polled provider's car now, forgetting why it stopped or waited — the owner just acted. */
  restartPolling(carId: number): Promise<void> {
    return this.serially(() => this.restartPollingNow(carId));
  }

  private async restartPollingNow(carId: number): Promise<void> {
    await this.storage.put("carId", carId);
    await this.poller(await this.carRow(carId))?.restart();
    await this.storage.delete("lastError");
    await this.schedule(carId, 1_000);
  }

  /**
   * The cron's entry point: poll a car whose deadline has come round. The cron
   * reads those deadlines from D1 precisely so it does not have to wake every
   * object to ask, so this is only called when there is work to do.
   */
  pollDue(carId: number): Promise<void> {
    return this.serially(async () => {
      await this.storage.put("carId", carId);
      const alarm = await this.storage.getAlarm();
      const now = Date.now();
      // A live alarm means the fast loop owns this car — driving, charging, or
      // mid-wake. The cron's deadline is only a watchdog there; do not poll
      // twice. One long overdue was lost, and this is what heals it.
      if (alarmOwnsLoop(alarm, now)) return;
      // The cron read a deadline this object has since moved: the tick it
      // queued behind (or a suspend) went onto the cron's clock — asleep,
      // suspended, a 429's back-off — and the wait is not over yet.
      const due = await this.storage.get<number>("nextDueAt");
      if (alarm === null && due !== undefined && due > now + CRON_SLACK_MS) return;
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
  private async schedule(carId: number, delayMs: number): Promise<void> {
    const at = Date.now() + Math.max(0, delayMs);
    if (delayMs >= CRON_PERIOD_MS) {
      // The buffer batches a loop faster than the cron. Off it, a buffered row
      // would wait for the next poll — 21 minutes for the last position before
      // a Tesla suspends. Not at the cost of the schedule: rows that cannot be
      // written now stay buffered for the next flush.
      await this.flushBuffer(this.repo(carId), true).catch(() => {});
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
    const written = await this.storage.get<number>("nextDueAt");
    if (!exact && written !== undefined && Math.abs(at - written) < NEXT_DUE_WRITE_SLACK_MS) return;
    await this.env.DB.prepare("UPDATE cars SET next_due_at = ? WHERE id = ?").bind(at, carId).run();
    await this.storage.put("nextDueAt", at);
  }

  /** Off both clocks: no alarm, and nothing for the cron to pick up. */
  private async unschedule(carId: number): Promise<void> {
    await this.storage.deleteAlarm();
    await this.storage.delete("nextDueAt");
    await this.env.DB.prepare("UPDATE cars SET next_due_at = NULL WHERE id = ?").bind(carId).run();
  }

  async getSummary(): Promise<CarSummaryDto | null> {
    const carId = await this.carId();
    if (carId === null) return null;
    const state = await this.machineState();
    const settings = await this.repo(carId).getCarSettings();
    const summary = buildSummary(carId, state, settings);
    summary.lastFetchAt = (await this.storage.get<number>("lastFetchAt")) ?? null;
    summary.lastError = (await this.storage.get<string>("lastError")) ?? null;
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

  /** Manual suspend (PUT /api/v1/cars/:id/logging/suspend). */
  suspendLogging(): Promise<{ ok: boolean; reason?: string }> {
    throw new Error("clean-room: not implemented");
  }

  /** Undo a manual suspend (PUT /api/v1/cars/:id/logging/resume). */
  resumeLogging(): Promise<{ ok: boolean }> {
    throw new Error("clean-room: not implemented");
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
    if (await this.isAwake()) return { ok: true };

    const result = await this.send(carId, car, { kind: "wake" });
    if (!result.ok) return result;

    await this.noteWakeSent();
    await this.schedule(carId, 1_000);
    return { ok: true };
  }

  /** Whether the state machine already holds the car as awake, so a wake would be wasted. */
  private isAwake(): Promise<boolean> {
    throw new Error("clean-room: not implemented");
  }

  /** Tell the state machine a wake was sent on the owner's say-so. */
  private noteWakeSent(): Promise<void> {
    throw new Error("clean-room: not implemented");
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

  private async tickSafely(): Promise<void> {
    try {
      await this.tick();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await this.storage.put("lastError", `tick failed: ${message}`);
      const carId = await this.carId();
      // Try again at the idle cadence, a minute.
      if (carId !== null) await this.schedule(carId, 60_000);
    }
  }

  private async tick(): Promise<void> {
    const carId = await this.carId();
    if (carId === null) return;

    const repo = this.repo(carId);
    const settings = await repo.getCarSettings();
    if (!settings.enabled) {
      await this.flushBuffer(repo, true);
      await this.unschedule(carId);
      return;
    }

    const car = await this.carRow(carId);
    const poller = this.poller(car);
    if (!car || !poller) {
      // A provider this build cannot poll (a database from a newer EVBook), or
      // a car whose row is gone: read nothing, and say so.
      await this.storage.put(
        "lastError",
        car ? `EVBook cannot read a ${car.provider} car` : "Car is not in the database",
      );
      await this.schedule(carId, 6 * 60 * 60_000);
      return;
    }

    const state = await this.machineState();
    const result = await poller.pass(this.polledCar(carId, car), state);
    const minDelayMs = poller.minDelayMs;
    if (result.kind === "wait") {
      if (result.error !== undefined) await this.storage.put("lastError", result.error);
      await this.schedule(carId, Math.max(minDelayMs, result.untilMs));
      return;
    }

    await this.storage.delete("lastError");
    await this.storage.put("lastFetchAt", Date.now());
    // The pass's own clock started before its calls did.
    const delayMs = result.kind === "event" && result.nextAt !== undefined ? result.nextAt - Date.now() : undefined;
    await this.dispatch(carId, state, result, settings, { delayMs, minDelayMs });
  }

  /**
   * Hand what a pass read to the state machine, write the outcome, and arm the
   * next poll. `pace.delayMs` overrides the state machine's cadence (most
   * providers' reads are paced by their quota, core/<provider>/pace.ts), and
   * `pace.minDelayMs` is the poller's floor, applied to either.
   */
  private dispatch(
    _carId: number,
    _state: MachineState,
    _read: Exclude<PassResult, { kind: "wait" }>,
    _settings: unknown,
    _pace: Pace,
  ): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  // ---- position write buffer ----

  private async pushBuffer(row: BufferedPosition): Promise<void> {
    const buffer = (await this.storage.get<BufferedPosition[]>("buffer")) ?? [];
    buffer.push(row);
    await this.storage.put("buffer", buffer);
    if (buffer.length === 1) await this.storage.put("bufferStartedAt", Date.now());
  }

  /** Writes buffered positions to D1. `force` bypasses the size/age check. */
  private async flushBuffer(repo: Repo, force: boolean): Promise<void> {
    const buffer = (await this.storage.get<BufferedPosition[]>("buffer")) ?? [];
    if (buffer.length === 0) return;
    const startedAt = (await this.storage.get<number>("bufferStartedAt")) ?? 0;
    const due = force || buffer.length >= BUFFER_MAX_ROWS || Date.now() - startedAt >= BUFFER_MAX_AGE_MS;
    if (!due) return;

    await repo.insertPositions(buffer);
    await this.storage.delete("buffer");
    await this.storage.delete("bufferStartedAt");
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
    const last = await this.storage.get<TyreMark>("tyreMark");
    const due =
      last == null ||
      last.flags !== flags ||
      reading.date_at - last.at >= TYRE_READING_INTERVAL_MS ||
      // A car clock that went backwards (or a restored object) starts afresh.
      reading.date_at < last.at;
    if (!due) return;
    await repo.insertTyreReading(reading);
    await this.storage.put("tyreMark", { at: reading.date_at, flags } satisfies TyreMark);
  }
}
