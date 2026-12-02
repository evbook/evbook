import type { BufferedPosition } from "../src/core/bufferedPosition";
import {
  handleEvent,
  type ExecutorSink,
  type Handled,
  type MachineRepo,
  type WriteReport,
} from "../src/core/machine/executor";
import type { MachineEvent } from "../src/core/machine/machine";
import { DEFAULT_SLEEP_SETTINGS, readingAt, type SleepSettings } from "../src/core/machine/rules";
import { freshState, type FreshOptions, type MachineState } from "../src/core/machine/state";
import type { VehicleData } from "../src/core/tesla/wire";
import { Repo } from "../src/db/repo";
import { localDb, type LocalDb } from "./local-db";

/**
 * The car state machine end to end without an actor: the real executor and
 * write layer over an in-memory database, positions held in memory as the
 * replay holds them, every write-layer call recorded with its arguments.
 */

export interface RecordedWrite {
  name: string;
  args: unknown[];
  /** Positions still waiting in the store when the call was made. */
  buffered: number;
}

export interface RigOptions extends FreshOptions {
  carId?: number;
  /** Live logging (span bounds, first drive reading) or replay. Default live. */
  live?: boolean;
  /** Creation time of the fresh state. */
  now?: number;
  settings?: Partial<SleepSettings>;
  /** Called for a live cold start's leftovers; recorded either way. */
  closeLeftovers?: ExecutorSink["closeLeftovers"];
}

export class MachineRig {
  readonly db: LocalDb;
  readonly repo: Repo;
  readonly carId: number;
  readonly live: boolean;
  settings: SleepSettings;
  state: MachineState;
  buffer: BufferedPosition[] = [];
  /** Every write-layer call, in order. */
  readonly writes: RecordedWrite[] = [];
  readonly reports: WriteReport[] = [];
  /** Every state stored, in order. */
  readonly checkpoints: MachineState[] = [];
  readonly leftovers: { driving: boolean; charging: boolean; updating: boolean }[] = [];
  /** Make the named write-layer call throw once. */
  failNext: string | null = null;
  /** Make the next SQL statement matching this pattern fail, wherever it runs (pricing included). */
  failSql: RegExp | null = null;
  #closeLeftovers: RigOptions["closeLeftovers"];

  constructor(options: RigOptions = {}) {
    this.carId = options.carId ?? 1;
    this.db = localDb(this.carId);
    const real = this.db.db;
    const failing: typeof real = {
      prepare: (sql: string) => {
        if (this.failSql?.test(sql)) {
          this.failSql = null;
          throw new Error(`refused (rig): ${sql.slice(0, 40)}`);
        }
        return real.prepare(sql);
      },
      batch: (statements) => real.batch(statements),
    };
    this.repo = new Repo(failing, this.carId);
    this.live = options.live ?? true;
    this.settings = { ...DEFAULT_SLEEP_SETTINGS, ...options.settings };
    this.state = freshState(options.now ?? 0, options);
    this.#closeLeftovers = options.closeLeftovers;
  }

  /** The write layer, recording each call and failing one on request. */
  get recordingRepo(): MachineRepo {
    const repo = this.repo;
    return new Proxy(repo, {
      get: (target, name, receiver) => {
        const value = Reflect.get(target, name, receiver) as unknown;
        if (typeof value !== "function") return value;
        return async (...args: unknown[]) => {
          this.writes.push({ name: String(name), args, buffered: this.buffer.length });
          if (this.failNext === name) {
            this.failNext = null;
            throw new Error(`${String(name)} refused (rig)`);
          }
          return (value as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    }) as MachineRepo;
  }

  sink(): ExecutorSink {
    return {
      repo: this.recordingRepo,
      live: this.live,
      bufferPosition: async (row) => {
        this.buffer.push(row);
      },
      flushPositions: () => this.flush(),
      checkpoint: async (state) => {
        this.state = state;
        this.checkpoints.push(state);
      },
      closeLeftovers: async (doing) => {
        this.leftovers.push(doing);
        await this.#closeLeftovers?.(doing);
      },
      report: (write) => this.reports.push(write),
    };
  }

  async flush(): Promise<void> {
    const rows = this.buffer;
    this.buffer = [];
    await this.repo.insertPositions(rows);
  }

  async handle(event: MachineEvent, now: number): Promise<Handled> {
    const handled = await handleEvent(this.state, event, { now, settings: this.settings }, this.sink());
    this.state = handled.state;
    return handled;
  }

  /** A full reading, by default at its own time. */
  read(v: VehicleData, now = readingAt(v, 0)): Promise<Handled> {
    return this.handle({ kind: "reading", data: v }, now);
  }

  status(status: "online" | "asleep" | "offline", now: number): Promise<Handled> {
    return this.handle({ kind: "status", status }, now);
  }

  /** The names of the write-layer calls made since `from`. */
  callsSince(from: number): string[] {
    return this.writes.slice(from).map((w) => w.name);
  }

  #closed = false;

  /** Idempotent. */
  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    this.db.close();
  }
}
