import { DatabaseSync, type StatementSync } from "node:sqlite";
import type { SqlDatabase } from "../ports";

/**
 * A `SqlDatabase` over `node:sqlite` — the Node runtime's database, and the
 * import CLI's way of driving the real `Repo` and the real state machine
 * against a local SQLite file (the very file `wrangler dev` serves as D1, or a
 * throwaway one whose rows are then dumped as SQL for `wrangler d1 import`).
 *
 * Only the surface the worker code actually uses is implemented (`prepare`,
 * `bind`, `first`, `all`, `run`, `raw`, `batch`, `exec`); the rest of the D1
 * interface is not reachable from an import, so the result is cast at the
 * boundary rather than stubbed out.
 */

type Bindable = string | number | bigint | Uint8Array | null;

interface Meta {
  duration: number;
  changes: number;
  last_row_id: number;
  changed_db: boolean;
  rows_read: number;
  rows_written: number;
}

/**
 * Binds what D1 binds — null, numbers, strings, bytes, and booleans as 0/1 —
 * and refuses what it refuses. Turning undefined into NULL and an object into
 * its string here let a mistake pass on Node that D1 throws on.
 */
function coerce(value: unknown): Bindable {
  if (value === null) return null;
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number" || typeof value === "bigint" || typeof value === "string") return value;
  if (value instanceof Uint8Array) return value;
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  throw new TypeError(`cannot bind ${value === undefined ? "undefined" : typeof value}: D1 does not accept it either`);
}

/**
 * How many prepared statements stay cached. The app's own SQL is a few hundred
 * distinct strings; an import's multi-row INSERTs carry their values inline, so
 * each is new, and an unbounded cache would keep every one of them for good.
 */
const STATEMENT_CACHE_SIZE = 500;

class SqliteD1 {
  /** Least recently used first (a Map iterates in insertion order). */
  private readonly statements = new Map<string, StatementSync>();
  private transactionDepth = 0;

  constructor(readonly db: DatabaseSync) {}

  statement(sql: string): StatementSync {
    let cached = this.statements.get(sql);
    if (cached) {
      this.statements.delete(sql);
    } else {
      cached = this.db.prepare(sql);
      if (this.statements.size >= STATEMENT_CACHE_SIZE) {
        this.statements.delete(this.statements.keys().next().value!);
      }
    }
    this.statements.set(sql, cached);
    return cached;
  }

  prepare(sql: string): SqliteD1Statement {
    return new SqliteD1Statement(this, sql, []);
  }

  async batch(statements: SqliteD1Statement[]): Promise<unknown[]> {
    // D1 batches are atomic.
    const savepoint = this.transactionDepth > 0;
    // Counted only once it is open: a BEGIN that throws must not leave every
    // later batch thinking it is nested.
    this.db.exec(savepoint ? "SAVEPOINT d1_batch" : "BEGIN");
    this.transactionDepth++;
    try {
      const results = statements.map((statement) => statement.execute());
      this.db.exec(savepoint ? "RELEASE d1_batch" : "COMMIT");
      return results;
    } catch (error) {
      // ROLLBACK TO keeps the savepoint open; RELEASE pops it. When SQLite has
      // already rolled back (a COMMIT that failed on a full disk, say), the
      // ROLLBACK throws too — and the error worth reporting is the first one.
      try {
        this.db.exec(savepoint ? "ROLLBACK TO d1_batch; RELEASE d1_batch" : "ROLLBACK");
      } catch {
        // Already rolled back.
      }
      throw error;
    } finally {
      this.transactionDepth--;
    }
  }

  async exec(sql: string): Promise<{ count: number; duration: number }> {
    const started = performance.now();
    this.db.exec(sql);
    return { count: 0, duration: performance.now() - started };
  }
}

class SqliteD1Statement {
  constructor(
    private readonly owner: SqliteD1,
    private readonly sql: string,
    private readonly params: Bindable[],
  ) {}

  bind(...values: unknown[]): SqliteD1Statement {
    return new SqliteD1Statement(this.owner, this.sql, values.map(coerce));
  }

  /** Runs the statement synchronously; `batch` needs this inside its transaction. */
  execute(): { success: true; results: Record<string, unknown>[]; meta: Meta } {
    const started = performance.now();
    const statement = this.owner.statement(this.sql);
    // changes() keeps the count of the last INSERT/UPDATE/DELETE, so a SELECT
    // would report the previous write's. Only a statement that moved
    // total_changes() wrote anything.
    const before = this.owner.statement("SELECT total_changes() AS t").get() as { t: number };
    const results = statement.all(...(this.params as never[])) as Record<string, unknown>[];
    // Cached like every other statement: an import runs this hundreds of
    // thousands of times, and preparing it each time is pure overhead.
    const after = this.owner
      .statement("SELECT changes() AS n, last_insert_rowid() AS id, total_changes() AS t")
      .get() as {
      n: number;
      id: number;
      t: number;
    };
    const changes = Number(after.t) === Number(before.t) ? 0 : Number(after.n);
    return {
      success: true,
      results,
      meta: {
        duration: performance.now() - started,
        changes,
        last_row_id: Number(after.id),
        changed_db: changes > 0,
        rows_read: results.length,
        rows_written: changes,
      },
    };
  }

  async first(column?: string): Promise<unknown> {
    const row = this.execute().results[0];
    if (row === undefined) return null;
    return column === undefined ? row : (row[column] ?? null);
  }

  async all(): Promise<unknown> {
    return this.execute();
  }

  async run(): Promise<unknown> {
    const { success, meta } = this.execute();
    return { success, meta, results: [] };
  }

  async raw(options?: { columnNames?: boolean }): Promise<unknown[]> {
    const { results } = this.execute();
    const columns = results[0] ? Object.keys(results[0]) : [];
    const rows = results.map((row) => columns.map((column) => row[column]));
    return options?.columnNames ? [columns, ...rows] : rows;
  }
}

export interface LocalSqlite {
  db: SqlDatabase;
  sqlite: DatabaseSync;
  close(): void;
}

/**
 * Opens a SQLite file as a `SqlDatabase`. `synchronous = NORMAL` under WAL
 * keeps a half-million-row import to minutes instead of hours without risking
 * the file on anything short of a power cut.
 */
export function openSqlite(path: string): LocalSqlite {
  const sqlite = new DatabaseSync(path);
  sqlite.exec("PRAGMA journal_mode = WAL");
  sqlite.exec("PRAGMA synchronous = NORMAL");
  sqlite.exec("PRAGMA temp_store = MEMORY");
  sqlite.exec("PRAGMA foreign_keys = ON");
  // A second connection to the file (`--migrate-only` during a deploy, the
  // import CLI) makes a write wait its turn instead of failing at once.
  sqlite.exec("PRAGMA busy_timeout = 5000");
  const wrapper = new SqliteD1(sqlite);
  return {
    db: wrapper as unknown as SqlDatabase,
    sqlite,
    close: () => sqlite.close(),
  };
}
