import { copyFileSync, mkdtempSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, expect, it } from "bun:test";
import { runMigrations } from "./migrate";

describe("runMigrations", () => {
  it("applies the real migrations in order, once, into d1_migrations", () => {
    const sqlite = new DatabaseSync(":memory:");

    const first = runMigrations(sqlite, "./migrations");
    expect(first[0]).toBe("0001_init.sql");
    expect(first).toEqual([...first].sort());

    // The schema is actually there.
    const tables = sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('cars', 'positions', 'drives')")
      .all();
    expect(tables.length).toBe(3);

    // Bookkeeping matches wrangler's, so a moved database is never re-applied.
    const rows = sqlite.prepare("SELECT name FROM d1_migrations ORDER BY id").all() as { name: string }[];
    expect(rows.map((row) => row.name)).toEqual(first);
    expect(runMigrations(sqlite, "./migrations")).toEqual([]);
  });

  describe("databases from before the pre-release migrations 0001–0018 were merged", () => {
    const OLD_SERIES_TAIL = [
      "0002_lfp_from_vin.sql",
      "0005_currency.sql",
      "0017_telemetry.sql",
      "0018_address_own_poi.sql",
    ];
    const record = (sqlite: DatabaseSync, names: string[]) => {
      const insert = sqlite.prepare("INSERT INTO d1_migrations (name) VALUES (?)");
      for (const name of names) insert.run(name);
    };

    it("leaves a database that ran the whole old series alone, and applies what follows", () => {
      // The schema itself came from the old series; the merged file is identical.
      const sqlite = new DatabaseSync(":memory:");
      runMigrations(sqlite, "./migrations");
      record(sqlite, OLD_SERIES_TAIL);

      const directory = mkdtempSync(join(tmpdir(), "evbook-merged-"));
      copyFileSync("./migrations/0001_init.sql", join(directory, "0001_init.sql"));
      // A later migration reuses a number the old series had; only names count.
      writeFileSync(join(directory, "0002_next.sql"), "CREATE TABLE next_thing (id INTEGER PRIMARY KEY);");
      expect(runMigrations(sqlite, directory)).toEqual(["0002_next.sql"]);
      expect(runMigrations(sqlite, directory)).toEqual([]);
    });

    it("lets a database created from the merged file carry on with new migrations", () => {
      const directory = mkdtempSync(join(tmpdir(), "evbook-merged-"));
      copyFileSync("./migrations/0001_init.sql", join(directory, "0001_init.sql"));
      const sqlite = new DatabaseSync(":memory:");
      expect(runMigrations(sqlite, directory)).toEqual(["0001_init.sql"]);

      writeFileSync(join(directory, "0002_next.sql"), "CREATE TABLE next_thing (id INTEGER PRIMARY KEY);");
      expect(runMigrations(sqlite, directory)).toEqual(["0002_next.sql"]);
      expect(runMigrations(sqlite, directory)).toEqual([]);
    });

    it("refuses a database that stopped part-way through the old series", () => {
      const sqlite = new DatabaseSync(":memory:");
      runMigrations(sqlite, "./migrations");
      record(sqlite, ["0002_lfp_from_vin.sql", "0005_currency.sql"]);
      expect(() => runMigrations(sqlite, "./migrations")).toThrow(/pre-release migrations/);
    });

    it("refuses a database that only ever ran the original 0001", () => {
      // Same name as the merged file, but none of what came after it.
      const sqlite = new DatabaseSync(":memory:");
      sqlite.exec(
        `CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE,
           applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL);
         CREATE TABLE cars (id INTEGER PRIMARY KEY);`,
      );
      record(sqlite, ["0001_init.sql"]);
      expect(() => runMigrations(sqlite, "./migrations")).toThrow(/pre-release migrations/);
    });
  });

  it("0016 keeps every charge sample, and turns a Pleos car's stored zeros back into unknowns", () => {
    // The schema as it stood before 0016.
    const directory = mkdtempSync(join(tmpdir(), "evbook-0016-"));
    for (const name of readdirSync("./migrations").filter((name) => name < "0016")) {
      copyFileSync(join("./migrations", name), join(directory, name));
    }
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec("PRAGMA foreign_keys = ON");
    runMigrations(sqlite, directory);
    sqlite.exec(
      "INSERT INTO cars (id, vin, name, provider, inserted_at, updated_at) VALUES (1, 'T', 'Tesla', 'tesla', 0, 0), (2, 'P', 'Ioniq', 'pleos', 0, 0);" +
        "INSERT INTO charging_processes (id, car_id, start_date_at, end_date_at, charge_energy_used, cost_cents) " +
        "VALUES (10, 1, 0, 60000, 0, 50), (20, 2, 0, 60000, 0, 50);" +
        "INSERT INTO charges (charging_process_id, date_at, charge_energy_added, charger_power, ideal_battery_range_km, " +
        "rated_battery_range_km) VALUES (10, 0, 0, 0, 0, 300), (10, 60000, 0, 0, 0, 300), " +
        "(20, 0, 0, 0, 0, 280), (20, 60000, 0, 0, 0, 281);",
    );

    expect(runMigrations(sqlite, "./migrations")).toContain("0016_nullable_charge_readings.sql");
    const samples = sqlite
      .prepare(
        "SELECT charging_process_id AS session, charge_energy_added AS energy, charger_power AS power, " +
          "ideal_battery_range_km AS ideal, rated_battery_range_km AS rated FROM charges ORDER BY id",
      )
      .all();
    expect(samples).toEqual([
      // A Tesla's 0 kW is a reading: plugged in, drawing nothing.
      { session: 10, energy: 0, power: 0, ideal: 0, rated: 300 },
      { session: 10, energy: 0, power: 0, ideal: 0, rated: 300 },
      { session: 20, energy: null, power: null, ideal: null, rated: 280 },
      { session: 20, energy: null, power: null, ideal: null, rated: 281 },
    ]);
    expect(
      sqlite
        .prepare("SELECT id, charge_energy_used AS used, cost_stale AS stale FROM charging_processes ORDER BY id")
        .all(),
    ).toEqual([
      { id: 10, used: 0, stale: 0 },
      { id: 20, used: null, stale: 1 },
    ]);
    // A sample without power can be written now.
    sqlite.exec("INSERT INTO charges (charging_process_id, date_at) VALUES (20, 120000)");
  });

  it("rolls a failing migration back and leaves it unrecorded", () => {
    const directory = mkdtempSync(join(tmpdir(), "evbook-migrate-"));
    writeFileSync(join(directory, "0001_ok.sql"), "CREATE TABLE ok (id INTEGER PRIMARY KEY);");
    writeFileSync(join(directory, "0002_bad.sql"), "CREATE TABLE bad (id INTEGER PRIMARY KEY);\nSYNTAX ERROR;");

    const sqlite = new DatabaseSync(":memory:");
    expect(() => runMigrations(sqlite, directory)).toThrow(/0002_bad\.sql/);
    // 0001 applied and recorded; 0002 fully rolled back, half-table included.
    expect(sqlite.prepare("SELECT name FROM d1_migrations").all()).toEqual([{ name: "0001_ok.sql" }]);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name = 'bad'").all()).toEqual([]);
  });
});
