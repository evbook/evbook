import type { SqlDatabase, SqlStatement } from "../platform/ports";

/**
 * Write error: one rule (clean-room-specs/_AMENDMENTS-7 W1–W4, replacing A2,
 * B1, C1, C2, F1 and M6 R47), as pure decisions over the record the vehicle
 * actor keeps, plus the database wrapper that tells it what a poll tried to
 * store.
 *
 * - **A store attempt** is a write of a row the logger needs: a reading's
 *   outcome, or the car's own state. A statement that changes no row is not
 *   one, and a poll that stores nothing counts neither way (W1).
 * - **Entering.** Three failed store attempts in a row, whatever their texts;
 *   a successful one resets the count (W2).
 * - **While in it.** The car is asked at most once per falling-asleep silence
 *   period (a status read, and a full read only if it says online). About once
 *   a minute a store probe retries the oldest held reading, or else rewrites
 *   the car's own state, asking the car nothing (W3).
 * - **Leaving.** The first store attempt that succeeds ends it (W4).
 */

export interface WriteErrorRecord {
  /** The last failed store attempt's message, for the card. */
  message: string;
  /** Store attempts failed in a row. */
  count: number;
  /** In write error: the car is asked nothing before this, one silence period after it was last asked. */
  nextCarReadAt: number | null;
  /** In write error: the next store probe. No poll before this, whatever the cron's deadline says. */
  nextCheckAt: number | null;
}

/** Store attempts failed in a row that put the car in write error. */
export const FAILURES_BEFORE_WRITE_ERROR = 3;
/** Before that, a poll whose store attempt failed is followed by another this soon. */
export const FAILED_TICK_RETRY_MS = 60_000;
/** In write error, a store probe this often. */
export const DATABASE_CHECK_EVERY_MS = 60_000;

export function inWriteError(record: WriteErrorRecord | null): boolean {
  return (record?.count ?? 0) >= FAILURES_BEFORE_WRITE_ERROR;
}

/**
 * A poll's store attempt failed with `message`. `askedCar`: whether that poll
 * asked the car anything, which starts a new silence period. Returns the new
 * record and how soon to poll again.
 */
export function afterFailure(
  last: WriteErrorRecord | null,
  message: string,
  now: number,
  silenceMs: number,
  askedCar: boolean,
): { record: WriteErrorRecord; retryMs: number } {
  const count = (last?.count ?? 0) + 1;
  const record: WriteErrorRecord = { message, count, nextCarReadAt: null, nextCheckAt: null };
  if (!inWriteError(record)) return { record, retryMs: FAILED_TICK_RETRY_MS };
  record.nextCarReadAt = askedCar || !last?.nextCarReadAt ? now + silenceMs : last.nextCarReadAt;
  record.nextCheckAt = now + DATABASE_CHECK_EVERY_MS;
  return { record, retryMs: DATABASE_CHECK_EVERY_MS };
}

/** In write error, the car was asked: another silence period starts. */
export function afterCarAsked(record: WriteErrorRecord, now: number, silenceMs: number): WriteErrorRecord {
  return { ...record, nextCarReadAt: now + silenceMs };
}

/** In write error, a poll that stored nothing and failed nothing: the next probe in a minute. */
export function afterQuietPoll(record: WriteErrorRecord, now: number): WriteErrorRecord {
  return { ...record, nextCheckAt: now + DATABASE_CHECK_EVERY_MS };
}

/** Whether a poll now is held off: in write error, before its next probe (within the cron's slack). */
export function heldOff(record: WriteErrorRecord | null, now: number, slackMs: number): boolean {
  if (!inWriteError(record)) return false;
  const next = record?.nextCheckAt ?? null;
  return next !== null && now < next - slackMs;
}

/** In write error, whether the car may be asked now. */
export function carDue(record: WriteErrorRecord, now: number): boolean {
  return now >= (record.nextCarReadAt ?? 0);
}

/** A stored record as this version reads it, or null. */
export function readWriteErrorRecord(raw: unknown): WriteErrorRecord | null {
  if (typeof raw !== "object" || raw === null) return null;
  const r = raw as Partial<WriteErrorRecord>;
  if (typeof r.message !== "string" || typeof r.count !== "number") return null;
  return {
    message: r.message,
    count: r.count,
    nextCarReadAt: typeof r.nextCarReadAt === "number" ? r.nextCarReadAt : null,
    nextCheckAt: typeof r.nextCheckAt === "number" ? r.nextCheckAt : null,
  };
}

// ---- telling a store attempt from a statement that changes nothing (W1) ----

/** What the write statements of one poll came to. */
export interface StoreTally {
  /** Statements that wrote at least one row. */
  stored: number;
  /** Write statements that failed. */
  failed: number;
  /** The first failure's message. */
  message: string | null;
  /** Successful store attempts before the first failure: any, and the failure starts a new run (W2). */
  storedAtFailure: number;
}

export function emptyTally(): StoreTally {
  return { stored: 0, failed: 0, message: null, storedAtFailure: 0 };
}

function noteFailure(t: StoreTally, error: unknown): void {
  if (t.failed === 0) {
    t.storedAtFailure = t.stored;
    t.message = error instanceof Error ? error.message : String(error);
  }
  t.failed++;
}

const WRITE = /^\s*(WITH\b[\s\S]*?\b)?(INSERT|UPDATE|DELETE|REPLACE)\b/i;
/** The cron's deadline is the runtime's own bookkeeping, not a row the logger needs. */
const NOT_A_STORE = /next_due_at/;

function isStore(sql: string): boolean {
  return WRITE.test(sql) && !NOT_A_STORE.test(sql);
}

function rowsWritten(result: unknown): number {
  const meta = (result as { meta?: { changes?: number; rows_written?: number } } | null)?.meta;
  return Number(meta?.rows_written ?? meta?.changes ?? 0);
}

/**
 * The database, tallying into `tally()` what each write statement did: a
 * success that wrote a row, or a failure. A write that changed nothing is
 * neither (W1). Reads pass through untouched.
 */
export function tallyingDatabase(inner: SqlDatabase, tally: () => StoreTally): SqlDatabase {
  const INNER = Symbol("inner");
  const SQL = Symbol("sql");
  const note = async <T>(sql: string, run: () => Promise<T>, written: (result: T) => number): Promise<T> => {
    if (!isStore(sql)) return run();
    try {
      const result = await run();
      if (written(result) > 0) tally().stored++;
      return result;
    } catch (error) {
      noteFailure(tally(), error);
      throw error;
    }
  };
  const wrap = (statement: SqlStatement, sql: string): SqlStatement =>
    ({
      [INNER]: statement,
      [SQL]: sql,
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      // A row back from a write means it wrote one (`RETURNING`).
      first: (column?: string) =>
        note(
          sql,
          () => (column === undefined ? statement.first() : statement.first(column)),
          (row) => (row == null ? 0 : 1),
        ),
      all: () =>
        note(
          sql,
          () => statement.all(),
          (result) => Math.max(rowsWritten(result), result.results.length),
        ),
      run: () => note(sql, () => statement.run(), rowsWritten),
      raw: (...args: unknown[]) => (statement as unknown as { raw: (...a: unknown[]) => unknown }).raw(...args),
    }) as unknown as SqlStatement;
  return {
    prepare: (sql: string) => wrap(inner.prepare(sql), sql),
    batch: async <T>(statements: SqlStatement[]) => {
      const sqls = statements.map((s) => (s as unknown as Record<symbol, string>)[SQL] ?? "");
      const unwrapped = statements.map((s) => (s as unknown as Record<symbol, SqlStatement>)[INNER] ?? s);
      const anyStore = sqls.some(isStore);
      if (!anyStore) return inner.batch<T>(unwrapped);
      try {
        const results = await inner.batch<T>(unwrapped);
        const written = results.reduce(
          (sum, result, i) =>
            sum + (isStore(sqls[i]!) ? Math.max(rowsWritten(result), result.results?.length ?? 0) : 0),
          0,
        );
        if (written > 0) tally().stored++;
        return results;
      } catch (error) {
        noteFailure(tally(), error);
        throw error;
      }
    },
  } as SqlDatabase;
}
