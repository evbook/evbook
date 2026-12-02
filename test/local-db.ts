import { runMigrations } from "../src/platform/node/migrate";
import { openSqlite, type LocalSqlite } from "../src/platform/node/sqlite";

/**
 * A fresh in-memory database with every migration applied and one car, for
 * `bun test` specs that run the real SQL on the Node platform's SQLite
 * adapter. The workerd specs cover D1 itself.
 */
export interface LocalDb extends LocalSqlite {
  /** Rows of a query, positional binds. */
  rows<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): T[];
  /** The first row of a query, or null. */
  row<T = Record<string, unknown>>(sql: string, ...binds: unknown[]): T | null;
  count(table: string, where?: string, ...binds: unknown[]): number;
}

export function localDb(carId = 1, car: { provider?: string; eid?: number | null } = {}): LocalDb {
  const local = openSqlite(":memory:");
  runMigrations(local.sqlite, "./migrations");
  local.sqlite
    .prepare(
      "INSERT INTO cars (id, eid, vid, vin, name, provider, inserted_at, updated_at) VALUES (?, ?, ?, ?, 'Bro', ?, 0, 0)",
    )
    .run(carId, car.eid === undefined ? 10 : car.eid, 20, `VIN${carId}`, car.provider ?? "tesla");
  local.sqlite.prepare("INSERT INTO car_settings (car_id) VALUES (?)").run(carId);

  const rows = <T>(sql: string, ...binds: unknown[]): T[] =>
    local.sqlite.prepare(sql).all(...(binds as never[])) as unknown as T[];
  return {
    ...local,
    rows,
    row: <T>(sql: string, ...binds: unknown[]): T | null => rows<T>(sql, ...binds)[0] ?? null,
    count: (table: string, where = "1 = 1", ...binds: unknown[]) =>
      rows<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${where}`, ...binds)[0]!.n,
  };
}
