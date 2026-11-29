import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "bun:test";
import { dumpSql } from "./dump";

const root = resolve(import.meta.dirname, "../..");
const directories: string[] = [];

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function migrated(): DatabaseSync {
  const sqlite = new DatabaseSync(":memory:");
  const migrations = join(root, "migrations");
  for (const name of readdirSync(migrations)
    .filter((file) => file.endsWith(".sql"))
    .sort()) {
    sqlite.exec(readFileSync(join(migrations, name), "utf8"));
  }
  return sqlite;
}

describe("dumping an import as SQL", () => {
  it("dumps only the charges of the car it dumps", async () => {
    // A TeslaMate backup can bring several cars into the throwaway database.
    const sqlite = migrated();
    for (const id of [1, 2]) {
      sqlite.exec(`INSERT INTO cars (id, vin, inserted_at, updated_at) VALUES (${id}, 'VIN${id}', 0, 0)`);
      sqlite.exec(`INSERT INTO charging_processes (id, car_id, start_date_at) VALUES (${id}, ${id}, 1000)`);
      sqlite.exec(
        `INSERT INTO charges (charging_process_id, date_at, charge_energy_added, charger_power, ideal_battery_range_km) VALUES (${id}, 1000, 1, 11, 300)`,
      );
    }
    const directory = mkdtempSync(join(tmpdir(), "evbook-dump-"));
    directories.push(directory);

    const result = await dumpSql(sqlite, 1, join(directory, "import.sql"));

    expect(result.perTable).toMatchObject({ cars: 1, charging_processes: 1, charges: 1 });
    // And the file imports into an empty database without breaking a foreign key.
    const target = migrated();
    target.exec("PRAGMA foreign_keys = ON");
    target.exec(readFileSync(result.path, "utf8"));
    expect(target.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    expect(target.prepare("SELECT charging_process_id AS id FROM charges").all()).toEqual([{ id: 1 }]);
  });
});
