import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { runImport } from "../index";
import { memoryBundle } from "../bundle";
import { BACKUP_VIN_1, BACKUP_VIN_2, OTHER_NAMES, pgBackup } from "../../../../test/pg-backup";

/**
 * End to end: a PostgreSQL backup in, rows out of the real D1, through the same
 * replay the live logger's state machine runs.
 */

beforeEach(async () => {
  for (const table of ["charges", "charging_processes", "positions", "drives", "states", "updates", "cars"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
});

function backup() {
  return memoryBundle("backup.sql", { "backup.sql": pgBackup(OTHER_NAMES) });
}

describe("importing a PostgreSQL backup", () => {
  it("rebuilds the first car's drives and charge", async () => {
    const report = await runImport({ db: env.DB, bundle: backup() });
    expect(report.source).toBe("pg-backup");
    expect(report.vin).toBe(BACKUP_VIN_1);
    expect(report.drives).toBe(2);
    expect(report.distanceKm).toBeCloseTo(9.9 + 3, 0);
    expect(report.chargingProcesses).toBe(1);
    expect(report.energyAddedKwh).toBeCloseTo(2.5, 1);

    const car = await env.DB.prepare("SELECT id, name FROM cars WHERE vin = ?").bind(BACKUP_VIN_1).first<{
      id: number;
      name: string;
    }>();
    expect(car?.name).toBe("Blue");
    const charge = await env.DB.prepare(
      "SELECT start_battery_level, end_battery_level FROM charging_processes WHERE car_id = ?",
    )
      .bind(car!.id)
      .first<{ start_battery_level: number; end_battery_level: number }>();
    expect(charge).toMatchObject({ start_battery_level: 71, end_battery_level: 76 });
  });

  it("imports another car of the backup when asked", async () => {
    const report = await runImport({ db: env.DB, bundle: backup(), vin: BACKUP_VIN_2 });
    expect(report.vin).toBe(BACKUP_VIN_2);
    expect(report.drives).toBe(1);
    expect(report.chargingProcesses).toBe(0);
  });

  it("replaces rather than duplicates when imported twice", async () => {
    await runImport({ db: env.DB, bundle: backup() });
    await runImport({ db: env.DB, bundle: backup() });
    const drives = await env.DB.prepare("SELECT COUNT(*) AS n FROM drives").first<{ n: number }>();
    expect(drives!.n).toBe(2);
  });
});
