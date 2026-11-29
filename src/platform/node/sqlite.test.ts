import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { openSqlite } from "./sqlite";

/** The D1 stand-in on its own: batch atomicity, result meta, the statement cache. */

function fresh() {
  const database = openSqlite(":memory:");
  database.sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT NOT NULL)");
  return database;
}

type Meta = { changes: number; changed_db: boolean; rows_written: number };

describe("openSqlite", () => {
  it("reports no changes for a SELECT that follows a write", async () => {
    const { db } = fresh();
    const insert = (await db.prepare("INSERT INTO t (v) VALUES ('a'), ('b')").run()) as { meta: Meta };
    expect(insert.meta.changes).toBe(2);

    const select = (await db.prepare("SELECT * FROM t").all()) as { meta: Meta };
    expect(select.meta).toMatchObject({ changes: 0, changed_db: false, rows_written: 0 });

    const update = (await db.prepare("UPDATE t SET v = 'c' WHERE id = 1").run()) as { meta: Meta };
    expect(update.meta.changes).toBe(1);
  });

  it("leaves no transaction open after a failed batch, even after a BEGIN that threw", async () => {
    const { db, sqlite } = fresh();
    // Something else holds a transaction: the batch's BEGIN throws.
    sqlite.exec("BEGIN");
    await expect(db.batch([db.prepare("INSERT INTO t (v) VALUES ('a')")])).rejects.toThrow();
    sqlite.exec("COMMIT");

    // A batch that fails part-way rolls back whole and closes its transaction.
    await expect(
      db.batch([db.prepare("INSERT INTO t (v) VALUES ('b')"), db.prepare("INSERT INTO t (v) VALUES (NULL)")]),
    ).rejects.toThrow();
    expect(sqlite.isTransaction).toBe(false);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(0);

    await db.batch([db.prepare("INSERT INTO t (v) VALUES ('c')")]);
    expect(sqlite.isTransaction).toBe(false);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(1);
  });

  it("binds what D1 binds, and refuses undefined and objects as D1 does", async () => {
    const { db } = fresh();
    expect(await db.prepare("SELECT ? AS x").bind(true).first("x")).toBe(1);
    expect(() => db.prepare("INSERT INTO t (v) VALUES (?)").bind(undefined).run()).toThrow(/undefined/);
    expect(() => db.prepare("INSERT INTO t (v) VALUES (?)").bind({ a: 1 }).run()).toThrow(/object/);
  });

  it("keeps a bounded number of prepared statements", async () => {
    const { db } = fresh();
    // An import's multi-row INSERTs: every one a new SQL string.
    for (let i = 0; i < 2_000; i++) await db.prepare(`INSERT INTO t (v) VALUES ('${i}')`).run();
    const cache = (db as unknown as { statements: Map<string, unknown> }).statements;
    expect(cache.size).toBeLessThanOrEqual(500);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM t").first("n")).toBe(2_000);
  });

  it("sets a busy timeout, so a second connection to the file waits for the lock", () => {
    const path = join(mkdtempSync(join(tmpdir(), "evbook-sqlite-")), "db.sqlite");
    const { sqlite } = openSqlite(path);
    expect(sqlite.prepare("PRAGMA busy_timeout").get()).toEqual({ timeout: 5000 });
  });
});
