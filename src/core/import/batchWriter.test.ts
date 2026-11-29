import { describe, expect, it } from "bun:test";
import { BatchWriter, lit } from "./batchWriter";
import { openSqlite } from "../../platform/node/sqlite";
import type { SqlDatabase, SqlStatement } from "../../platform/ports";

function table() {
  const local = openSqlite(":memory:");
  local.sqlite.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)");
  const batches: number[] = [];
  const db: SqlDatabase = {
    prepare: (sql) => local.db.prepare(sql),
    exec: (sql) => local.db.exec(sql),
    batch: (statements: SqlStatement[]) => {
      batches.push(statements.length);
      return local.db.batch(statements);
    },
  };
  const values = () =>
    (local.sqlite.prepare("SELECT v FROM t ORDER BY id").all() as { v: string | null }[]).map((r) => r.v);
  return { db, batches, values };
}

describe("lit", () => {
  it("writes each value as a SQL literal", () => {
    expect([null, undefined, true, false, 4.5, Number.NaN, "it's", "a\0b"].map(lit)).toEqual([
      "NULL",
      "NULL",
      "1",
      "0",
      "4.5",
      "NULL",
      "'it''s'",
      "'ab'",
    ]);
  });
});

describe("BatchWriter", () => {
  it("writes nothing until it flushes, then commits everything in one batch", async () => {
    const { db, batches, values } = table();
    const writer = new BatchWriter(db);
    const committed: string[] = [];
    writer.multiInsert("INSERT INTO t (v) VALUES ", `(${lit("a")})`);
    writer.multiInsert("INSERT INTO t (v) VALUES ", `(${lit("b")})`);
    writer.afterCommit(() => committed.push("counted"));
    expect(values()).toEqual([]);
    expect(committed).toEqual([]);

    await writer.flush();
    expect(values()).toEqual(["a", "b"]);
    expect(batches).toEqual([1]);
    expect(committed).toEqual(["counted"]);
  });

  it("records the new id of each returning insert", async () => {
    const { db } = table();
    const writer = new BatchWriter(db);
    const ids: Record<string, number> = {};
    writer.returningInsert("INSERT INTO t (v) VALUES (?)", ["x"], ids, 70);
    writer.multiInsert("INSERT INTO t (v) VALUES ", "('y')");
    writer.returningInsert("INSERT INTO t (v) VALUES (?)", ["z"], ids, 71);
    await writer.flush();
    expect(ids).toEqual({ "70": 1, "71": 3 });
  });

  it("starts another statement past 400 rows, and is full after eight", async () => {
    const { db, batches, values } = table();
    const writer = new BatchWriter(db);
    for (let i = 0; i < 400 * 8; i++) {
      expect(writer.full).toBe(false);
      writer.multiInsert("INSERT INTO t (v) VALUES ", `(${lit(String(i))})`);
    }
    // The eighth statement is still open until the next row closes it.
    writer.multiInsert("INSERT INTO t (v) VALUES ", "('last')");
    expect(writer.full).toBe(true);
    await writer.flush();
    expect(batches).toEqual([9]);
    expect(values()).toHaveLength(400 * 8 + 1);
  });
});
