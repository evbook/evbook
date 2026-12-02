import { describe, expect, it } from "bun:test";
import { pgBackupSource } from "./pgBackup";
import { memoryBundle } from "../bundle";
import { detectSources } from "../sources";
import type { ImportSnapshot } from "../types";
import {
  BACKUP_START,
  BACKUP_VIN_1,
  BACKUP_VIN_2,
  COMMON_NAMES,
  OTHER_NAMES,
  pgBackup,
} from "../../../../test/pg-backup";

const MIN = 60_000;

async function collect(
  names = COMMON_NAMES,
  vin?: string,
): Promise<{ snapshots: ImportSnapshot[]; warnings: string[] }> {
  const warnings: string[] = [];
  const snapshots: ImportSnapshot[] = [];
  const bundle = memoryBundle("backup.sql", { "backup.sql": pgBackup(names) });
  for await (const snapshot of pgBackupSource.snapshots(bundle, { vin, warn: (w) => warnings.push(w) })) {
    snapshots.push({ at: snapshot.at, data: structuredClone(snapshot.data) });
  }
  return { snapshots, warnings };
}

describe("detecting a backup", () => {
  for (const [label, names] of [
    ["common table names", COMMON_NAMES],
    ["other table names", OTHER_NAMES],
  ] as const) {
    it(`recognises the tables by their columns (${label})`, async () => {
      const bundle = memoryBundle("backup.sql", { "backup.sql": pgBackup(names) });
      const [best] = await detectSources(bundle);
      expect(best!.source.id).toBe("pg-backup");
      expect(best!.detection.confidence).toBeGreaterThan(0.9);
      expect(best!.detection.vin).toBe(BACKUP_VIN_1);
      expect(best!.detection.vins).toEqual([BACKUP_VIN_1, BACKUP_VIN_2]);
      expect(best!.detection.recognised).toEqual([
        `${names.samples} (samples)`,
        `${names.readings} (charger readings)`,
        `${names.cars} (cars)`,
        `${names.versions} (software versions)`,
      ]);
    });
  }

  it("leaves CSV exports and other text alone", async () => {
    const detection = await pgBackupSource.detect(memoryBundle("notes.txt", { "notes.txt": "hello\nworld" }));
    expect(detection.confidence).toBe(0);
    const csv = await pgBackupSource.detect(
      memoryBundle("x.zip", { "driving_states.csv": "Timestamp (UTC),Latitude\n" }),
    );
    expect(csv.confidence).toBe(0);
  });

  it("reads the span of the samples", async () => {
    const bundle = memoryBundle("backup.sql", { "backup.sql": pgBackup() });
    expect(await pgBackupSource.span!(bundle)).toEqual({ firstAt: BACKUP_START, lastAt: BACKUP_START + 243 * MIN });
  });
});

describe("rebuilding samples", () => {
  it("keeps to the chosen car", async () => {
    const one = await collect(COMMON_NAMES, BACKUP_VIN_1);
    const two = await collect(COMMON_NAMES, BACKUP_VIN_2);
    expect(one.snapshots.every((s) => s.data.vin === BACKUP_VIN_1)).toBe(true);
    expect(two.snapshots.filter((s) => s.data.drive_state?.shift_state === "D")).toHaveLength(5);
    expect(two.snapshots.some((s) => s.data.charge_state?.charging_state)).toBe(false);
    await expect(collect(COMMON_NAMES, "5YJ3E7EB2LF999999")).rejects.toThrow(/no car with VIN/);
  });

  it("drives while a sample belongs to a trip, and parks a second after its last one", async () => {
    const { snapshots } = await collect();
    const shifts = snapshots.map((s) => [s.at - BACKUP_START, s.data.drive_state?.shift_state]);
    expect(shifts.slice(0, 11)).toEqual([
      ...Array.from({ length: 10 }, (_, i) => [i * MIN, "D"]),
      [9 * MIN + 1000, "P"],
    ]);
    const parkedAfterTrip2 = snapshots.at(-1)!;
    expect(parkedAfterTrip2.at).toBe(BACKUP_START + 243 * MIN + 1000);
    expect(parkedAfterTrip2.data.drive_state?.shift_state).toBe("P");
  });

  it("converts kilometres to the miles Tesla reports", async () => {
    const { snapshots } = await collect();
    const first = snapshots[0]!.data;
    expect(first.vehicle_state?.odometer).toBeCloseTo(1000 * 0.621371, 2);
    expect(first.drive_state?.speed).toBeCloseTo(66 * 0.621371, 2);
    expect(first.charge_state?.battery_range).toBeCloseTo(360 * 0.621371, 2);
    expect(first.vehicle_state?.tpms_pressure_fl).toBe(2.9);
    expect(first.vehicle_config).toMatchObject({ car_type: "model3", trim_badging: "74D" });
    expect(first.vehicle_state?.car_version).toBe("2025.2.6");
  });

  it("charges while the charger delivers, then unplugs", async () => {
    const { snapshots } = await collect(OTHER_NAMES);
    const charging = snapshots.filter((s) => s.data.charge_state?.charging_state);
    expect(charging.map((s) => s.data.charge_state?.charging_state)).toEqual([
      "Charging",
      "Charging",
      "Charging",
      "Charging",
      "Charging",
      "Complete",
      ...Array(charging.length - 6).fill("Disconnected"),
    ]);
    const last = charging[5]!.data;
    expect(last.charge_state?.charge_energy_added).toBe(2.5);
    expect(last.charge_state?.battery_level).toBe(76);
    expect(last.charge_state?.charger_phases).toBe(3);
    // Parked where trip 1 ended.
    expect(last.drive_state?.latitude).toBe(52.59);
    expect(snapshots.at(-1)!.data.vehicle_state?.car_version).toBe("2025.8.3");
  });

  it("thins quiet stretches but never a transition", async () => {
    const warnings: string[] = [];
    const bundle = memoryBundle("backup.sql", { "backup.sql": pgBackup() });
    const thinned: string[] = [];
    for await (const s of pgBackupSource.snapshots(bundle, { minIntervalS: 3600, warn: (w) => warnings.push(w) })) {
      thinned.push(`${s.data.drive_state?.shift_state}/${s.data.charge_state?.charging_state}`);
    }
    expect(thinned).toContain("P/Charging");
    expect(thinned).toContain("P/Complete");
    expect(thinned).toContain("P/Disconnected");
    expect(thinned.filter((x) => x.startsWith("D/")).length).toBe(2);
  });
});
