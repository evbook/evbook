import type { ActorStorage, SqlDatabase, SqlStatement } from "../src/platform/ports";

/**
 * Bindings that count what Cloudflare bills: storage entries read and
 * written (a delete counts as a write, absent key or not), and D1 rows read
 * and written. For the quota budgets of clean-room-specs/_AMENDMENTS-5.
 * Alarms are not storage entries and are not counted.
 */

export interface StorageCount {
  reads: string[];
  writes: string[];
}

export interface CountingStorage {
  storage: ActorStorage;
  count: StorageCount;
  reset(): void;
}

/** `inner` behind a counter. A new wrapper is a new object: memory keyed on the storage starts empty, as after an eviction. */
export function countingStorage(inner: ActorStorage): CountingStorage {
  const count: StorageCount = { reads: [], writes: [] };
  const keysOf = (k: string | string[] | Record<string, unknown>) =>
    typeof k === "string" ? [k] : Array.isArray(k) ? k : Object.keys(k);
  const storage: ActorStorage = {
    get: ((key: string | string[]) => {
      count.reads.push(...keysOf(key));
      return (inner.get as (k: unknown) => Promise<unknown>)(key);
    }) as ActorStorage["get"],
    put: ((key: string | Record<string, unknown>, value?: unknown) => {
      count.writes.push(...keysOf(key));
      return typeof key === "string" ? inner.put(key, value) : inner.put(key);
    }) as ActorStorage["put"],
    delete: ((key: string | string[]) => {
      count.writes.push(...keysOf(key));
      return (inner.delete as (k: unknown) => Promise<unknown>)(key);
    }) as ActorStorage["delete"],
    deleteAll: () => inner.deleteAll(),
    list: (options) => inner.list(options),
    getAlarm: () => inner.getAlarm(),
    setAlarm: (at) => inner.setAlarm(at),
    deleteAlarm: () => inner.deleteAlarm(),
  };
  return {
    storage,
    count,
    reset: () => {
      count.reads.length = 0;
      count.writes.length = 0;
    },
  };
}

export interface RowCount {
  read: number;
  written: number;
  /** The statements that wrote rows, for a failing budget's message. */
  writers: string[];
}

/**
 * A D1-shaped database that adds up `meta.rows_read` and `meta.rows_written`
 * (or `changes` where the binding gives no `rows_written`). `first()` is served
 * through `all()` so its rows are counted too.
 */
export function countingDatabase(inner: SqlDatabase): { db: SqlDatabase; count: RowCount; reset(): void } {
  const count: RowCount = { read: 0, written: 0, writers: [] };
  const note = (sql: string, meta: Record<string, unknown> | undefined) => {
    if (!meta) return;
    count.read += Number(meta.rows_read ?? 0);
    const written = Number(meta.rows_written ?? meta.changes ?? 0);
    if (written > 0 && /^\s*(WITH|INSERT|UPDATE|DELETE|REPLACE)/i.test(sql)) {
      count.written += written;
      count.writers.push(sql.slice(0, 60));
    }
  };
  const SQL = Symbol("sql");
  const INNER = Symbol("inner");
  const wrap = (statement: SqlStatement, sql: string): SqlStatement =>
    ({
      [SQL]: sql,
      [INNER]: statement,
      bind: (...values: unknown[]) => wrap(statement.bind(...values), sql),
      first: async (column?: string) => {
        const result = await statement.all();
        note(sql, result.meta as Record<string, unknown>);
        const row = (result.results[0] ?? null) as Record<string, unknown> | null;
        return column === undefined ? row : (row?.[column] ?? null);
      },
      all: async () => {
        const result = await statement.all();
        note(sql, result.meta as Record<string, unknown>);
        return result;
      },
      run: async () => {
        const result = await statement.run();
        note(sql, result.meta as Record<string, unknown>);
        return result;
      },
      raw: (...args: unknown[]) => (statement as unknown as { raw: (...a: unknown[]) => unknown }).raw(...args),
    }) as unknown as SqlStatement;
  const db = {
    prepare: (sql: string) => wrap(inner.prepare(sql), sql),
    batch: async (statements: SqlStatement[]) => {
      const results = await inner.batch(
        statements.map((s) => (s as unknown as Record<symbol, SqlStatement>)[INNER] ?? s),
      );
      results.forEach((result, i) =>
        note(
          (statements[i] as unknown as Record<symbol, string>)[SQL] ?? "",
          (result as { meta?: Record<string, unknown> }).meta,
        ),
      );
      return results;
    },
  } as unknown as SqlDatabase;
  return {
    db,
    count,
    reset: () => {
      count.read = 0;
      count.written = 0;
      count.writers.length = 0;
    },
  };
}
