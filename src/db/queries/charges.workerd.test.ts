import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar, seedGeofence } from "../../../test/seed";
import { getCharge, samePlace, samePlaceCharges } from "./charges";

const CAR_ID = 48;
const T = 1_780_000_000_000;

describe("a charge's connector", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID);
  });

  it("is the type most samples reported, never the gaps between them", async () => {
    const cp = await env.DB.prepare(
      `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added)
       VALUES (?, ?, ?, 20) RETURNING id`,
    )
      .bind(CAR_ID, T, T + 3_600_000)
      .first<{ id: number }>();
    // More samples without a type than with one.
    const types = ["CCS", null, null, null, "CCS"];
    for (const [i, type] of types.entries()) {
      await env.DB.prepare(
        `INSERT INTO charges (charging_process_id, date_at, battery_level, charge_energy_added, charger_power,
                              ideal_battery_range_km, fast_charger_type)
         VALUES (?, ?, 50, ?, 100, 200, ?)`,
      )
        .bind(cp!.id, T + i * 60_000, i, type)
        .run();
    }
    expect((await getCharge(env.DB, cp!.id, "rated"))?.chargerType).toBe("CCS");
  });
});

describe("samePlace", () => {
  beforeEach(() => resetLoggedCar(CAR_ID));

  const HOME: [number, number] = [52.5, 13.4];
  const NEAR_HOME: [number, number] = [52.501, 13.401];
  const ELSEWHERE: [number, number] = [52.52, 13.4];

  async function placeCharge(opts: {
    at: number;
    where: [number, number] | null;
    energy: number;
    durationMin: number;
    costCents?: number | null;
    geofenceId?: number;
    reconstructed?: boolean;
  }): Promise<number> {
    const cp = await env.DB.prepare(
      `INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, duration_min,
         start_battery_level, end_battery_level, cost_cents, geofence_id, reconstructed)
       VALUES (?, ?, ?, ?, ?, 40, 80, ?, ?, ?) RETURNING id`,
    )
      .bind(
        CAR_ID,
        opts.at,
        opts.at + opts.durationMin * 60_000,
        opts.energy,
        opts.durationMin,
        opts.costCents ?? null,
        opts.geofenceId ?? null,
        opts.reconstructed ? 1 : 0,
      )
      .first<{ id: number }>();
    if (opts.where) {
      const p = await env.DB.prepare(
        "INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, ?, ?) RETURNING id",
      )
        .bind(CAR_ID, opts.at, opts.where[0], opts.where[1])
        .first<{ id: number }>();
      await env.DB.prepare("UPDATE charging_processes SET position_id = ? WHERE id = ?").bind(p!.id, cp!.id).run();
    }
    return cp!.id;
  }

  it("compares with the car's other sessions within reach of where it stood", async () => {
    const DAY = 86_400_000;
    const current = await placeCharge({ at: T + 3 * DAY, where: HOME, energy: 30, durationMin: 240, costCents: 900 });
    const a = await placeCharge({ at: T, where: NEAR_HOME, energy: 20, durationMin: 120, costCents: 400 });
    const b = await placeCharge({ at: T + DAY, where: HOME, energy: 10, durationMin: 120, costCents: null });
    await placeCharge({ at: T + 2 * DAY, where: ELSEWHERE, energy: 40, durationMin: 60, costCents: 2000 });
    await placeCharge({ at: T + 2 * DAY, where: HOME, energy: 0, durationMin: 60, reconstructed: true });

    const result = await samePlace(env.DB, current, "rated");
    expect(result?.match).toEqual({ kind: "nearby", radiusM: 250 });
    if (!result?.match) throw new Error("expected a match");
    expect(result.count).toBe(2);
    const f = result.figures;
    expect(f.energyKwh).toMatchObject({ value: 30, average: 15, count: 2, below: 2 });
    // 7.5 kW here; the others 30 kWh over 4 hours between them.
    expect(f.avgPowerKw.value).toBeCloseTo(7.5);
    expect(f.avgPowerKw.average).toBeCloseTo(7.5);
    // 30 c/kWh here; only the priced session counts for the others: 20 c/kWh, not 400 / 30.
    expect(f.costPerKwhCents.value).toBeCloseTo(30);
    expect(f.costPerKwhCents.average).toBeCloseTo(20);
    expect(f.costCents).toMatchObject({ value: 900, average: 400, count: 1, below: 1 });
    expect(f.batteryAddedPct).toMatchObject({ value: 40, average: 40 });
    // The others one by one, oldest first; an unpriced session has no price to draw.
    expect(result.at).toBe(T + 3 * DAY);
    expect(result.peers.map((p) => [p.id, p.figures.energyKwh, p.figures.costPerKwhCents])).toEqual([
      [a, 20, 20],
      [b, 10, null],
    ]);

    const list = await samePlaceCharges(env.DB, current, "rated", 50);
    expect(list?.charges.map((c) => c.id)).toEqual([current, b, a]);
    expect(list?.total).toBe(3);
  });

  it("takes the session's geo-fence as the place, and has nothing to match without one or a position", async () => {
    const home = await seedGeofence({ name: "Home", latitude: HOME[0], longitude: HOME[1] });
    const current = await placeCharge({ at: T + 1, where: null, energy: 10, durationMin: 60, geofenceId: home });
    const inside = await placeCharge({ at: T, where: ELSEWHERE, energy: 12, durationMin: 60, geofenceId: home });
    await placeCharge({ at: T, where: HOME, energy: 12, durationMin: 60 });
    expect((await samePlace(env.DB, current, "rated"))?.match).toEqual({ kind: "geofence", geofenceId: home });
    expect((await samePlaceCharges(env.DB, current, "rated", 50))?.charges.map((c) => c.id)).toEqual([current, inside]);

    const nowhere = await placeCharge({ at: T + 2, where: null, energy: 10, durationMin: 60 });
    expect(await samePlace(env.DB, nowhere, "rated")).toEqual({ match: null });
    expect(await samePlace(env.DB, 999_999, "rated")).toBeNull();
  });
});
