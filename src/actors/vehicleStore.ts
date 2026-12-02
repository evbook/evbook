import type { BufferedPosition } from "../core/bufferedPosition";
import { LEGACY_STATE_KEY, MACHINE_STATE_KEY, parseMachineState, type MachineState } from "../core/machine/state";
import { VehicleData } from "../core/tesla/wire";
import type { MachineEvent } from "../core/machine/machine";
import type { ActorStorage } from "../platform/ports";
import { readWriteErrorRecord, type WriteErrorRecord } from "./writeError";

/**
 * The vehicle actor's own storage, kept within Cloudflare's free-tier budgets
 * (clean-room-specs/_AMENDMENTS-5 E1–E4):
 *
 * - **One small record per poll.** Under `machine`: the state machine's state
 *   without its last reading, plus the runtime's bookkeeping (`Runtime`). Well
 *   under 512 bytes, and written only when its content changed.
 * - **The reading apart.** Under `reading`, written only when a new reading was
 *   accepted.
 * - **Nothing read twice, nothing deleted twice.** Every key this object read
 *   or wrote is remembered for the object's lifetime, absence included, so a
 *   key found absent is not read again and not deleted.
 *
 * The kept keys (`carId`, `nextDueAt`, `lastError`, `buffer`) keep their names
 * and shapes, since other code and the kept specs read them. `lastFetchAt` is
 * only read as a fallback from an object an older version wrote; it, the tyre
 * mark and the write-error record now live in the record. The buffer is held
 * in memory during a poll and stored once at its end (`persistBuffer`), and
 * its start time lives in memory only: after an eviction it restarts, which
 * can only delay a flush by its 30 s.
 */

export const READING_KEY = "reading";
/** Readings and status reads whose outcome is not stored yet, oldest first (amendments-7 W3, W4). */
export const PENDING_KEY = "pending";
/**
 * The most held events kept. A car in write error is asked at most once per
 * silence period, so this covers hours; past it the oldest are let go, and
 * the car's own next reading still tells where it is.
 */
export const HELD_MAX = 20;

/** A reading or status read not stored yet, with the time it was read. */
export type HeldEvent = MachineEvent & {
  at: number;
  /** Delay for the next poll once the remaining trail, tyre and buffer writes succeed. */
  appliedNextMs?: number;
};

/** The runtime's bookkeeping, stored in the record beside the machine's state. */
export interface Runtime {
  carId: number | null;
  /** When a pass last got an answer from the car (the summary's `lastFetchAt`). */
  seenAt: number | null;
  /** Whether `lastError` holds something; null when unknown (an object of an older version). */
  errorShown: boolean | null;
  /** The last tyre row written: its time, and the warnings and recommendations as one key. */
  tyreMark: { at: number; flags: string } | null;
  writeError: WriteErrorRecord | null;
  /** Whether `pending` holds events; null when unknown (an object of an older version). */
  held: boolean | null;
}

/** The longest write-error message kept in the record, so the record stays small (E3). */
const ERROR_TEXT_MAX = 80;

/**
 * The record's field names as stored: short, so the record stays under 512
 * bytes whatever it holds (E3). Unpacked to the machine's own names on load.
 */
const PACKED_MACHINE: Record<keyof Omit<MachineState, "last">, string> = {
  version: "v",
  phase: "p",
  since: "s",
  idleSince: "i",
  onlineReads: "o",
  firstOnlineAt: "f",
  confirmWake: "cw",
  leftovers: "lo",
  restDriveAt: "rd",
  restChargeAt: "rc",
  drive: "d",
  chargeId: "c",
  updateId: "u",
  lostDrive: "ld",
  trailDueAt: "t",
};
const PACKED_RUNTIME: Record<keyof Runtime, string> = {
  carId: "car",
  seenAt: "seen",
  errorShown: "err",
  tyreMark: "ty",
  writeError: "we",
  held: "h",
};

function pack<K extends string>(names: Record<K, string>, value: Record<K, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(names) as K[]) out[names[key]] = value[key];
  return out;
}

function unpack<K extends string>(names: Record<K, string>, packed: Record<string, unknown>): Record<K, unknown> {
  const out = {} as Record<K, unknown>;
  for (const key of Object.keys(names) as K[]) out[key] = packed[names[key]];
  return out;
}

/** The record as stored: `m` and `rt` with packed field names (`PACKED_MACHINE`, `PACKED_RUNTIME`). */
interface StoredRecord {
  /** The machine's state without `last`, or null before the first cold start. */
  m: Record<string, unknown> | null;
  /** The time of the reading stored under `reading` (its drive-state timestamp, or null). */
  r: number | null;
  rt: Record<string, unknown>;
}

function emptyRuntime(): Runtime {
  return { carId: null, seenAt: null, errorShown: null, tyreMark: null, writeError: null, held: null };
}

/** A key a reading can be matched by without comparing the whole of it. */
function readingKey(v: VehicleData | null): number | null {
  if (!v) return null;
  // An untimed reading still lives under READING_KEY; 0 is non-null so `#apply` reloads it.
  return v.drive_state?.timestamp ?? v.vehicle_state?.timestamp ?? 0;
}

/**
 * A stored record read without an object: its machine state (with `reading`,
 * the value under `READING_KEY`) and its runtime bookkeeping. For specs and
 * tools that look at a car's storage from outside.
 */
export function readStoredRecord(raw: unknown, reading: unknown): { machine: MachineState | null; rt: Runtime } {
  const record = (raw ?? {}) as Partial<StoredRecord> & { version?: unknown };
  if (record.version !== undefined) return { machine: parseMachineState(raw), rt: emptyRuntime() };
  const rtPacked = record.rt ? unpack(PACKED_RUNTIME, record.rt) : {};
  const we = (rtPacked as { writeError?: Record<string, unknown> | null }).writeError;
  const rt: Runtime = {
    ...emptyRuntime(),
    ...(rtPacked as Partial<Runtime>),
    writeError: we
      ? readWriteErrorRecord({ message: we.m, count: we.n, nextCarReadAt: we.r, nextCheckAt: we.k })
      : null,
  };
  const machine = record.m ? parseMachineState({ ...unpack(PACKED_MACHINE, record.m), last: reading ?? null }) : null;
  return { machine, rt };
}

export class VehicleStore {
  readonly rt: Runtime = emptyRuntime();
  #loaded = false;
  /** The record as last written or read, as JSON, to skip a write that changes nothing. */
  #recordJson: string | null = null;
  #machine: MachineState | null = null;
  /** Whether a record of either format was present when loaded (a car with a past). */
  #hadState = false;
  #reading: VehicleData | null = null;
  #legacy: boolean | null = null;
  #buffer: BufferedPosition[] | null = null;
  /** Whether the `buffer` key holds rows. */
  #bufferStored = false;
  /** Whether the buffer in memory differs from the stored one. */
  #bufferDirty = false;
  /** When the buffer last went from empty to one row (memory only; after an eviction, the moment it was read). */
  #bufferedSince: number | null = null;
  #due: number | null | undefined = undefined;
  #carIdKey: number | null | undefined = undefined;

  constructor(private readonly storage: ActorStorage) {}

  /** Read the record if this object has not yet (and the reading it points at). */
  async load(): Promise<void> {
    if (!this.#loaded) await this.sync();
  }

  /**
   * Read the record, the one read every call makes (E1). If it is not what this
   * object last wrote or read, something else changed the storage (a reset, a
   * restore): everything remembered is dropped and read afresh, and
   * `generation` moves on so the caller can drop what it remembers too.
   */
  async sync(aborted?: () => boolean): Promise<void> {
    const raw = await this.storage.get<unknown>(MACHINE_STATE_KEY);
    if (aborted?.()) return;
    const json = raw === undefined ? null : JSON.stringify(raw);
    if (this.#loaded && json === this.#recordJson) return;
    const record = raw as Partial<StoredRecord> | undefined;
    const reading = record?.m && record.r != null ? await this.storage.get(READING_KEY) : null;
    if (aborted?.()) return;
    // Publish the machine and its reading together. A failed read leaves the
    // old cache intact, so the next call retries the entire restore.
    if (this.#loaded) this.#forget();
    this.#apply(raw, json, reading);
  }

  /** Incremented whenever what this object remembered was dropped (see `sync`). */
  get generation(): number {
    return this.#generation;
  }

  #generation = 0;

  #forget(): void {
    Object.assign(this.rt, emptyRuntime());
    this.#machine = null;
    this.#reading = null;
    this.#hadState = false;
    this.#legacy = null;
    this.#buffer = null;
    this.#bufferMark = null;
    this.#bufferStored = false;
    this.#bufferDirty = false;
    this.#bufferedSince = null;
    this.#due = undefined;
    this.d1Due = undefined;
    this.#carIdKey = undefined;
    this.#held = undefined;
    this.#heldDirty = false;
    this.#generation++;
  }

  #apply(raw: unknown, json: string | null, reading: unknown): void {
    this.#loaded = true;
    this.#hadState = raw !== undefined;
    this.#recordJson = json;
    if (raw === undefined) return;
    const record = raw as Partial<StoredRecord> & { version?: unknown; last?: unknown };
    if (record.version !== undefined) {
      // A whole state in one value: an older layout, or a spec's planted state.
      this.#machine = parseMachineState(raw);
      this.#reading = this.#machine?.last ?? null;
      return;
    }
    if (record.rt && typeof record.rt === "object") {
      const rt = unpack(PACKED_RUNTIME, record.rt);
      this.rt.carId = typeof rt.carId === "number" ? rt.carId : null;
      this.rt.seenAt = typeof rt.seenAt === "number" ? rt.seenAt : null;
      this.rt.errorShown = typeof rt.errorShown === "boolean" ? rt.errorShown : null;
      const ty = rt.tyreMark as Runtime["tyreMark"] | undefined;
      this.rt.tyreMark = ty && typeof ty.at === "number" && typeof ty.flags === "string" ? ty : null;
      this.rt.held = typeof rt.held === "boolean" ? rt.held : null;
      const we = rt.writeError as Record<string, unknown> | null | undefined;
      this.rt.writeError = we
        ? readWriteErrorRecord({
            message: we.m,
            count: we.n,
            nextCarReadAt: we.r,
            nextCheckAt: we.k,
          })
        : null;
    }
    if (record.m) {
      const machine = unpack(PACKED_MACHINE, record.m);
      const parsed = VehicleData.safeParse(reading);
      this.#reading = parsed.success ? parsed.data : null;
      this.#machine = parseMachineState({ ...machine, last: this.#reading });
    }
  }

  /** Whether the previous version's state key is present: read once per object lifetime (E1). */
  async legacyPresent(): Promise<boolean> {
    if (this.#legacy === null) this.#legacy = (await this.storage.get(LEGACY_STATE_KEY)) !== undefined;
    return this.#legacy;
  }

  /** The previous version's keys are gone (deleted at a cold start). */
  legacyGone(): void {
    this.#legacy = false;
  }

  async machine(): Promise<MachineState | null> {
    await this.load();
    return this.#machine;
  }

  /** Whether any machine record was stored, usable or not. */
  async hadState(): Promise<boolean> {
    await this.load();
    return this.#hadState;
  }

  /** Store the machine's state with the runtime's bookkeeping: the record if it changed, the reading if it is new. */
  async saveMachine(state: MachineState): Promise<void> {
    await this.load();
    if (state.last !== this.#reading) {
      await this.storage.put(READING_KEY, state.last);
      this.#reading = state.last;
    }
    this.#machine = state;
    await this.commit();
  }

  /** Write the record if anything in it changed since it was last written or read. */
  async commit(): Promise<void> {
    await this.load();
    const { last: _last, ...small } = this.#machine ?? ({ last: null } as unknown as MachineState);
    const we = this.rt.writeError;
    const rt = pack(PACKED_RUNTIME, {
      ...this.rt,
      writeError: we
        ? {
            m: we.message.slice(0, ERROR_TEXT_MAX),
            n: we.count,
            r: we.nextCarReadAt,
            k: we.nextCheckAt,
          }
        : null,
    });
    const record: StoredRecord = {
      m: this.#machine ? pack(PACKED_MACHINE, small) : null,
      r: readingKey(this.#reading),
      rt,
    };
    const json = JSON.stringify(record);
    if (json === this.#recordJson) return;
    // Noted before the write, so a `sync` running meanwhile sees its own record, not a stranger's.
    this.#recordJson = json;
    await this.storage.put(MACHINE_STATE_KEY, record);
  }

  // ---- car id ----

  async carId(): Promise<number | null> {
    await this.load();
    if (this.rt.carId !== null) return this.rt.carId;
    if (this.#carIdKey === undefined) this.#carIdKey = (await this.storage.get<number>("carId")) ?? null;
    // Kept in the record from now on (stored with its next write), so it is read once.
    if (this.#carIdKey !== null) this.rt.carId = this.#carIdKey;
    return this.#carIdKey;
  }

  /** Register the car: the kept `carId` key and the record, each written only when it changes. */
  async setCarId(carId: number): Promise<void> {
    await this.load();
    if (this.rt.carId === carId) return;
    if (this.#carIdKey === undefined) this.#carIdKey = (await this.storage.get<number>("carId")) ?? null;
    if (this.#carIdKey !== carId) await this.storage.put("carId", carId);
    this.#carIdKey = carId;
    this.rt.carId = carId;
    await this.commit();
  }

  // ---- the card's error ----

  async showError(message: string): Promise<void> {
    await this.load();
    await this.storage.put("lastError", message);
    if (this.rt.errorShown !== true) {
      this.rt.errorShown = true;
      await this.commit();
    }
  }

  /** Clear the card's error, deleting the key only when it may hold something (E2). */
  async clearError(): Promise<void> {
    await this.load();
    if (this.rt.errorShown === false) return;
    await this.storage.delete("lastError");
    this.rt.errorShown = false;
  }

  async lastError(): Promise<string | null> {
    await this.load();
    if (this.rt.errorShown === false) return null;
    return (await this.storage.get<string>("lastError")) ?? null;
  }

  /** The summary's `lastFetchAt`: the record's, or an older version's own key. */
  async lastFetchAt(): Promise<number | null> {
    await this.load();
    if (this.rt.seenAt !== null) return this.rt.seenAt;
    return (await this.storage.get<number>("lastFetchAt")) ?? null;
  }

  // ---- the position buffer ----

  /** The buffered positions (read once per object lifetime). */
  async buffer(): Promise<BufferedPosition[]> {
    if (this.#buffer) return this.#buffer;
    const stored = (await this.storage.get<BufferedPosition[]>("buffer")) ?? [];
    this.#buffer = Array.isArray(stored) ? stored : [];
    this.#bufferStored = this.#buffer.length > 0;
    if (this.#bufferStored) this.#bufferedSince = Date.now();
    return this.#buffer;
  }

  bufferedSince(): number | null {
    return this.#buffer && this.#buffer.length > 0 ? this.#bufferedSince : null;
  }

  /** Add a row; stored at the end of the poll (`persistBuffer`). */
  async push(row: BufferedPosition): Promise<void> {
    const buffer = await this.buffer();
    buffer.push(row);
    if (buffer.length === 1) this.#bufferedSince = Date.now();
    this.#bufferDirty = true;
  }

  /** The buffer as a poll found it, less what it wrote: restored if the poll fails (`rollbackBuffer`). */
  #bufferMark: BufferedPosition[] | null = null;

  /** Note the buffer as a poll starts. */
  async markBuffer(): Promise<void> {
    this.#bufferMark = [...(await this.buffer())];
  }

  /**
   * The poll failed: the positions its reading added are dropped with the
   * reading, so a retry of it (F1) does not add them twice. Rows a flush
   * already wrote stay written.
   */
  async rollbackBuffer(): Promise<void> {
    if (!this.#bufferMark || !this.#buffer) return;
    this.#buffer = [...this.#bufferMark];
    this.#bufferedSince = this.#buffer.length > 0 ? (this.#bufferedSince ?? Date.now()) : null;
    this.#bufferDirty = true;
    this.#bufferMark = null;
    await this.persistBuffer();
  }

  /** The buffered rows were written to the database. */
  async emptyBuffer(): Promise<void> {
    if (this.#bufferMark) this.#bufferMark = [];
    this.#buffer = [];
    this.#bufferedSince = null;
    this.#bufferDirty = true;
    await this.persistBuffer();
  }

  /** Store the buffer if it changed: put while it holds rows, delete once when it no longer does. */
  async persistBuffer(): Promise<void> {
    if (!this.#bufferDirty || !this.#buffer) return;
    if (this.#buffer.length > 0) {
      await this.storage.put("buffer", this.#buffer);
      this.#bufferStored = true;
    } else if (this.#bufferStored) {
      await this.storage.delete("buffer");
      this.#bufferStored = false;
    }
    this.#bufferDirty = false;
  }

  // ---- events whose outcome is not stored yet (amendments-7 W3, W4) ----

  #held: HeldEvent[] | undefined = undefined;
  #heldDirty = false;

  /** The held events, oldest first. Read only when the record says there are some (E1). */
  async held(): Promise<HeldEvent[]> {
    if (this.#held === undefined) {
      if (this.rt.held === false) this.#held = [];
      else this.#held = parseHeld(await this.storage.get(PENDING_KEY));
    }
    return this.#held;
  }

  /** Hold one more event, letting the oldest go past `HELD_MAX`. Stored by `persistHeld`. */
  async hold(event: HeldEvent): Promise<void> {
    const held = await this.held();
    held.push(event);
    if (held.length > HELD_MAX) held.splice(0, held.length - HELD_MAX);
    this.#heldDirty = true;
  }

  /** Remember where a reading stopped, including one already at the head of the stored queue. */
  markApplied(event: HeldEvent, nextMs: number): void {
    event.appliedNextMs = nextMs;
    if (this.#held?.[0] === event) this.#heldDirty = true;
  }

  /** The oldest held event was stored. Stored by `persistHeld`. */
  async release(): Promise<void> {
    (await this.held()).shift();
    this.#heldDirty = true;
  }

  /** Store the held events if they changed: put while there are some, delete once when there are none. */
  async persistHeld(): Promise<void> {
    const held = await this.held();
    const any = held.length > 0;
    if (this.#heldDirty) {
      if (any) await this.storage.put(PENDING_KEY, held);
      else if (this.rt.held !== false) await this.storage.delete(PENDING_KEY);
      this.#heldDirty = false;
    }
    // Into the record, written with the poll's other bookkeeping.
    this.rt.held = any;
  }

  // ---- the cron's deadline ----

  /**
   * The deadline last written to the database for the cron, the watchdog's
   * included (which goes only there); undefined when this object has not
   * written one. Memory only.
   */
  d1Due: number | null | undefined = undefined;

  /** The deadline stored for the cron (`nextDueAt`), or null. */
  async due(): Promise<number | null> {
    if (this.#due === undefined) this.#due = (await this.storage.get<number>("nextDueAt")) ?? null;
    return this.#due;
  }

  async setDue(at: number): Promise<void> {
    await this.storage.put("nextDueAt", at);
    this.#due = at;
  }

  async clearDue(): Promise<void> {
    if ((await this.due()) !== null) await this.storage.delete("nextDueAt");
    this.#due = null;
  }
}

/** The held events as stored; a single reading is what the version before round 7 kept there. */
function parseHeld(raw: unknown): HeldEvent[] {
  if (raw === undefined || raw === null) return [];
  const list = Array.isArray(raw) ? raw : [{ kind: "reading", data: raw }];
  const out: HeldEvent[] = [];
  for (const item of list as Record<string, unknown>[]) {
    if (typeof item !== "object" || item === null) continue;
    if (item.kind === "status") {
      const status = item.status;
      if ((status === "online" || status === "asleep" || status === "offline") && typeof item.at === "number") {
        out.push({ kind: "status", status, at: item.at });
      }
    } else if (item.kind === "reading") {
      const parsed = VehicleData.safeParse(item.data);
      if (!parsed.success) continue;
      const at = typeof item.at === "number" ? item.at : (parsed.data.drive_state?.timestamp ?? null);
      if (typeof at === "number") {
        const event: HeldEvent = { kind: "reading", data: parsed.data, at };
        if (typeof item.appliedNextMs === "number" && Number.isFinite(item.appliedNextMs))
          event.appliedNextMs = item.appliedNextMs;
        out.push(event);
      }
    }
  }
  return out;
}
