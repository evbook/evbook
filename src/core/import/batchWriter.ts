import type { SqlDatabase, SqlStatement } from "../../platform/ports";

/** D1 refuses statements over 100 kB. */
const MAX_STATEMENT_CHARS = 90_000;
const MAX_ROWS_PER_STATEMENT = 400;
/** Multi-row statements per batch (one round trip). */
const STATEMENTS_PER_BATCH = 8;
/** Single-row statements per batch, for the tables whose new ids are needed. */
const RETURNING_PER_BATCH = 200;

/** One SQL literal. Values are typed by the mapping, never spliced from text unescaped. */
export function lit(value: string | number | boolean | null | undefined): string {
  if (value === null || value === undefined) return "NULL";
  if (typeof value === "boolean") return value ? "1" : "0";
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : "NULL";
  return `'${value.replaceAll("\0", "").replaceAll("'", "''")}'`;
}

/**
 * Collects a bulk write into as few D1 round trips as it will go in: rows whose
 * new ids are needed as single-row `RETURNING` inserts, every other row folded
 * into multi-row INSERTs of literal values (D1 allows 100 bound parameters, a
 * third of a position row). Nothing is written until `flush`, which commits the
 * lot as one batch.
 */
export class BatchWriter {
  private multi: string[] = [];
  private multiChars = 0;
  private multiRows = 0;
  private statements: SqlStatement[] = [];
  /** For RETURNING inserts: which statement it is, and what its id maps from. */
  private returning: { index: number; map: Record<string, number>; key: string }[] = [];
  /** Updates waiting for their batch to commit. */
  private pending: (() => void)[] = [];

  constructor(private readonly db: SqlDatabase) {}

  /** Enough is pending for one round trip. */
  get full(): boolean {
    return this.statements.length >= (this.returning.length > 0 ? RETURNING_PER_BATCH : STATEMENTS_PER_BATCH);
  }

  /** One row whose new id is recorded in `map` under `key` once the batch commits. */
  returningInsert(sql: string, values: unknown[], map: Record<string, number>, key: number): void {
    this.closeMulti();
    this.returning.push({ index: this.statements.length, map, key: String(key) });
    this.statements.push(this.db.prepare(`${sql} RETURNING id`).bind(...values));
  }

  /** One row of literals, `tuple`, appended to a multi-row INSERT opened by `prefix`. */
  multiInsert(prefix: string, tuple: string): void {
    if (
      this.multi.length > 0 &&
      (this.multiChars + tuple.length > MAX_STATEMENT_CHARS || this.multiRows >= MAX_ROWS_PER_STATEMENT)
    ) {
      this.closeMulti();
    }
    if (this.multi.length === 0) {
      this.multi.push(prefix);
      this.multiChars = prefix.length;
    } else {
      this.multi.push(",");
    }
    this.multi.push(tuple);
    this.multiChars += tuple.length + 1;
    this.multiRows++;
  }

  /** Runs `apply` once the batch now being collected has committed. */
  afterCommit(apply: () => void): void {
    this.pending.push(apply);
  }

  /** Commits whatever is pending. */
  async flush(): Promise<void> {
    this.closeMulti();
    if (this.statements.length > 0) {
      const results = await this.db.batch(this.statements);
      // By the statement's own place in the batch: a multi-row INSERT between two
      // returning ones would otherwise shift every id after it onto the wrong key.
      this.returning.forEach((target) => {
        const id = (results[target.index]?.results?.[0] as { id?: number } | undefined)?.id;
        if (typeof id === "number") target.map[target.key] = id;
      });
      this.statements = [];
      this.returning = [];
    }
    for (const apply of this.pending) apply();
    this.pending = [];
  }

  private closeMulti(): void {
    if (this.multi.length === 0) return;
    this.statements.push(this.db.prepare(this.multi.join("")));
    this.multi = [];
    this.multiChars = 0;
    this.multiRows = 0;
  }
}
