import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { VolvoPollState } from "../actors/volvoPoll";
import { clearDurableObject, clearTables } from "../../test/db";
import { FAKE_CLIENT, FakeVolvo, ex30 } from "../../test/fake-volvo";
import type { VehicleDO } from "./vehicle";

/**
 * A Volvo car's logger, end to end against the fake Volvo: the VehicleDO polls
 * through the Volvo pass, every answer is kept raw, and the readings go through
 * the same state machine as a Tesla's — so a drive and a charging session come
 * out of it as ordinary rows. Time moves by rewinding the pass's own clocks
 * (when each endpoint was last read), which is all its pacing looks at.
 */

const CAR_ID = 72;
const VIN = "YV1XZK1V8RX000072";
const MIN = 60_000;

let fake: FakeVolvo;

const vehicle = () => env.VEHICLE_DO.getByName(`car:${CAR_ID}`);
const volvoAuth = () => env.AUTH_DO.getByName("volvo");

async function poll() {
  await runInDurableObject(vehicle(), async (instance: VehicleDO) => {
    await (instance as unknown as { alarm(): Promise<void> }).alarm();
  });
}

async function pollState(): Promise<VolvoPollState> {
  return runInDurableObject(vehicle(), async (_i, state) => (await state.storage.get<VolvoPollState>("volvo"))!);
}

/** Pretend `ms` passed since the last pass: every clock the pacing reads moves back. */
async function rewind(ms: number) {
  await runInDurableObject(vehicle(), async (_i, state) => {
    const s = (await state.storage.get<VolvoPollState>("volvo"))!;
    for (const key of Object.keys(s.lastFetched) as (keyof typeof s.lastFetched)[]) s.lastFetched[key]! -= ms;
    if (s.session) s.session.at -= ms;
    if (s.budget) for (const bucket of Object.values(s.budget)) bucket.at -= ms;
    await state.storage.put("volvo", s);
    // The token cache would otherwise outlive a fake that forgot its tokens.
    await state.storage.delete("volvoAuthCache");
  });
}

/** The car's state as its summary reports it; "none" before the actor knows its car. */
async function carState(): Promise<string> {
  return (await vehicle().getSummary())?.state ?? "none";
}

/** What a pass that read nothing must leave as it was: the summary's state and data, and every logged row. */
async function unchangedByAPass() {
  const summary = await vehicle().getSummary();
  const rows: Record<string, number> = {};
  for (const table of ["positions", "drives", "charging_processes", "charges", "states"]) {
    rows[table] = (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())!.n;
  }
  return { state: summary?.state, since: summary?.since, dataAt: summary?.dataAt, rows };
}

async function dueIn(): Promise<number | null> {
  const row = await env.DB.prepare("SELECT next_due_at FROM cars WHERE id = ?")
    .bind(CAR_ID)
    .first<{ next_due_at: number | null }>();
  return row?.next_due_at == null ? null : row.next_due_at - Date.now();
}

async function alarmArmed(): Promise<boolean> {
  return (await runInDurableObject(vehicle(), (_i, state) => state.storage.getAlarm())) !== null;
}

async function lastError(): Promise<string | null> {
  return runInDurableObject(vehicle(), async (_i, state) => (await state.storage.get<string>("lastError")) ?? null);
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await clearDurableObject(() => volvoAuth());
  await clearDurableObject(() => vehicle());
  await clearTables(
    "provider_snapshots",
    "accounts",
    "charges",
    "charging_processes",
    "positions",
    "drives",
    "states",
    "cars",
  );
  const now = Date.now();
  await env.DB.prepare(
    "INSERT INTO cars (id, vin, provider, account, inserted_at, updated_at) VALUES (?, ?, 'volvo', 'volvo', ?, ?)",
  )
    .bind(CAR_ID, VIN, now, now)
    .run();
  await env.DB.prepare("INSERT INTO car_settings (car_id) VALUES (?)").bind(CAR_ID).run();

  fake = new FakeVolvo(ex30({ vin: VIN }));
  vi.spyOn(globalThis, "fetch").mockImplementation(fake.fetch);
  const auth = volvoAuth();
  expect(await auth.volvoSetCredentials(FAKE_CLIENT)).toEqual({ ok: true });
  const begun = await auth.volvoBeginAuthorization("https://x/api/v1/auth/volvo/callback");
  if (!begun.ok) throw new Error(begun.error);
  const { code, state } = fake.consent(begun.url);
  expect(await auth.volvoCompleteAuthorization(state, code)).toEqual({ ok: true });
  await runInDurableObject(vehicle(), (_i, s) => s.storage.put("carId", CAR_ID));
});

afterEach(async () => {
  await clearDurableObject(() => vehicle());
  vi.restoreAllMocks();
});

describe("a Volvo car's logger", () => {
  it("reads everything on its first pass, keeps it raw, and names the car", async () => {
    await poll();
    expect(await carState()).toBe("online");
    const endpoints = (
      await env.DB.prepare("SELECT endpoint FROM provider_snapshots ORDER BY id").all<{ endpoint: string }>()
    ).results.map((r) => r.endpoint);
    expect(endpoints).toEqual([
      "energy-state",
      "engine-status",
      "odometer",
      "location",
      "doors",
      "windows",
      "tyres",
      "diagnostics",
      "engine",
      "brakes",
      "warnings",
      "details",
    ]);
    const car = await env.DB.prepare("SELECT model, name FROM cars WHERE id = ?").bind(CAR_ID).first();
    expect(car).toEqual({ model: "EX30", name: "Volvo EX30" });
    const position = await env.DB.prepare("SELECT odometer, battery_level, latitude FROM positions WHERE car_id = ?")
      .bind(CAR_ID)
      .first();
    expect(position).toMatchObject({ battery_level: 62, latitude: 52.52 });
    expect((position as { odometer: number }).odometer).toBeCloseTo(12_345.6, 3);
    // The maintenance endpoints reach the card's diagnostics, fine readings as false.
    expect((await vehicle().getSummary())?.maintenance).toMatchObject({
      serviceStatus: "ok",
      serviceDistanceKm: 29631,
      serviceMonths: 23,
      washerFluidWarning: false,
      lampFailures: [],
    });
    // Parked: the next pass is the cron's, ten minutes out, with no alarm keeping the object resident.
    expect(await alarmArmed()).toBe(false);
    expect((await dueIn())!).toBeGreaterThan(9 * MIN);
  });

  it("stores a repeated answer once and only moves when it was last seen", async () => {
    await poll();
    await rewind(10 * MIN);
    await poll();
    const rows = await env.DB.prepare(
      "SELECT COUNT(*) AS n, MAX(checked_at - fetched_at) AS seen FROM provider_snapshots WHERE endpoint = 'energy-state'",
    ).first<{ n: number; seen: number }>();
    expect(rows!.n).toBe(1);
    expect(rows!.seen).toBeGreaterThanOrEqual(0);
    fake.set({ soc: 61 });
    await rewind(10 * MIN);
    await poll();
    expect(
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM provider_snapshots WHERE endpoint = 'energy-state'").first<{
        n: number;
      }>())!.n,
    ).toBe(2);
  });

  it("logs a drive from engine start to engine stop, on the minute cron", async () => {
    await poll();

    fake.set({ engine: "RUNNING" });
    await rewind(10 * MIN);
    await poll();
    expect(await carState()).toBe("driving");
    expect(await alarmArmed()).toBe(false);
    expect((await dueIn())!).toBeLessThanOrEqual(MIN);

    fake.set({ odometerKm: 12_350.6, lat: 52.53, soc: 60 });
    await rewind(MIN);
    await poll();
    fake.set({ engine: "STOPPED", odometerKm: 12_353.6, lat: 52.54, soc: 59 });
    await rewind(MIN);
    await poll();

    expect(await carState()).toBe("online");
    const drive = await env.DB.prepare("SELECT distance, end_date_at, start_km, end_km FROM drives WHERE car_id = ?")
      .bind(CAR_ID)
      .first<{ distance: number; end_date_at: number | null; start_km: number; end_km: number }>();
    expect(drive?.end_date_at).not.toBeNull();
    expect(drive?.distance).toBeCloseTo(8, 3);
    const positions = await env.DB.prepare("SELECT COUNT(*) AS n FROM positions WHERE drive_id IS NOT NULL").first<{
      n: number;
    }>();
    expect(positions!.n).toBeGreaterThanOrEqual(3);
  });

  it("hands on what a pass read before Volvo stopped it part way", async () => {
    await poll();
    fake.set({ engine: "RUNNING" });
    // The engine reads as running; the odometer that a drive's start then asks
    // for is refused for the moment.
    fake.failures.push({ match: "/odometer", status: 429, body: "{}", headers: { "Retry-After": "120" } });
    await rewind(10 * MIN);
    await poll();
    expect(await carState()).toBe("driving");
    // And the car still waits as long as Volvo said.
    expect((await dueIn())!).toBeGreaterThan(110_000);
  });

  it("does not ask again for a location Volvo refused, when the car changes mode", async () => {
    fake.failures.push({ match: "/location/", status: 403, body: '{"error":{"message":"Access Denied"}}' });
    await poll();
    const asked = () => fake.calls.filter((c) => c.includes("/location/")).length;
    const before = asked();
    fake.set({ engine: "RUNNING" });
    await rewind(10 * MIN);
    await poll();
    expect(await carState()).toBe("driving");
    expect(asked()).toBe(before);
  });

  it("logs a charging session with the energy integrated from the reported power", async () => {
    await poll();
    fake.set({ cable: "CONNECTED", charging: "CHARGING", chargeType: "AC", powerKw: 11 });
    await rewind(10 * MIN);
    await poll();
    expect(await carState()).toBe("charging");

    fake.set({ soc: 66 });
    await rewind(10 * MIN);
    await poll();
    fake.set({ soc: 68, charging: "DONE", powerKw: 0 });
    await rewind(10 * MIN);
    await poll();

    const session = await env.DB.prepare(
      "SELECT end_date_at, charge_energy_added, start_battery_level, end_battery_level FROM charging_processes WHERE car_id = ?",
    )
      .bind(CAR_ID)
      .first<{
        end_date_at: number | null;
        charge_energy_added: number;
        start_battery_level: number;
        end_battery_level: number;
      }>();
    expect(session?.end_date_at).not.toBeNull();
    // 11 kW for ten minutes, then a ramp from 11 to 0 over the next ten.
    expect(session?.charge_energy_added).toBeCloseTo(11 / 6 + 11 / 12, 2);
    expect(session).toMatchObject({ start_battery_level: 62, end_battery_level: 68 });
    const ac = await env.DB.prepare("SELECT fast_charger_present FROM charges LIMIT 1").first();
    expect(ac).toEqual({ fast_charger_present: 0 });
  });

  it("waits out a spent quota on one API and keeps reading the others", async () => {
    await poll();
    fake.quota.location = 0;
    await rewind(60 * MIN);
    await poll();
    const state = await pollState();
    expect(state.quotaUntil.location).toBeGreaterThan(Date.now() + 17 * 60 * MIN);
    expect(state.lastFetched.odometer).toBeGreaterThan(Date.now() - MIN);
    const summary = await vehicle().getSummary();
    expect(summary?.lastError).toContain("quota");
    expect(summary?.provider).toBe("volvo");

    const before = fake.calls.filter((c) => c.includes("/location/")).length;
    await rewind(60 * MIN);
    await poll();
    expect(fake.calls.filter((c) => c.includes("/location/")).length).toBe(before);
  });

  it("refreshes an expired access token once and carries on", async () => {
    await poll();
    fake.expireAccess();
    await rewind(10 * MIN);
    await poll();
    expect(await lastError()).toBeNull();
    expect(fake.calls.filter((c) => c.endsWith("/token")).length).toBe(2); // the consent, then one refresh
  });

  it("says so when the grant is gone, and asks for a new consent", async () => {
    await poll();
    fake.revokeAll();
    await rewind(10 * MIN);
    await poll();
    expect(await lastError()).toContain("reconnect");
    const status = await volvoAuth().volvoStatus();
    expect(status).toMatchObject({ connected: false, reauthReason: "grant_expired" });
  });

  it("parks a battery endpoint Volvo does not know for this car, and keeps reading the rest", async () => {
    fake.failures.push({ match: "/state", status: 404, body: '{"statusCode":404,"message":"NOT_FOUND"}' });
    await poll();
    const state = await pollState();
    expect(state.stopped).toBeNull();
    expect(state.missingUntil["energy-state"]).toBeGreaterThan(Date.now());
    expect(state.lastFetched.odometer).toBeDefined();
    expect(await carState()).toBe("online");
  });

  it("stops when Volvo knows nothing of the car, and starts again when the owner asks", async () => {
    fake.car = { ...fake.car, vin: "SOMEONE-ELSES-VIN" };
    await poll();
    expect((await pollState()).stopped?.reason).toBe("not_found");
    expect(await lastError()).toContain("does not know");
    fake.car = { ...fake.car, vin: VIN };
    await vehicle().restartPolling(CAR_ID);
    await poll();
    expect((await pollState()).stopped).toBeNull();
    expect(await lastError()).toBeNull();
  });

  it("stops on a market Volvo does not serve once the other APIs refuse the car too", async () => {
    const market = '{"message":"VIN does not belong to allowed markets"}';
    const unknown = '{"statusCode":404,"message":"NOT_FOUND"}';
    fake.failures.push({ match: "/state", status: 404, body: market });
    // What an EX30 in a market Volvo does not serve really answered (2026-11-11),
    // Location refused separately for want of its scope.
    for (const path of [
      "/engine-status",
      "/odometer",
      "/doors",
      "/windows",
      "/tyres",
      "/diagnostics",
      "/engine",
      "/brakes",
      "/warnings",
    ]) {
      fake.failures.push({
        match: path,
        status: 404,
        body: '{"error":{"message":"NOT_FOUND","description":"Does not belong to allowed markets"}}',
      });
    }
    fake.failures.push({
      match: "/location",
      status: 403,
      body: '{"error":{"message":"FORBIDDEN","description":"Client not allowed to access Location API"}}',
    });
    fake.failures.push({ match: `/vehicles/${VIN}`, status: 404, body: unknown });
    await poll();
    expect(await lastError()).toContain("market");
    expect((await pollState()).stopped?.reason).toBe("market");
  });

  it("keeps reading the Connected Vehicle API when only the Energy API refuses the market", async () => {
    fake.failures.push({ match: "/state", status: 404, body: '{"message":"VIN does not belong to allowed markets"}' });
    await poll();
    const state = await pollState();
    expect(state.stopped).toBeNull();
    expect(state.lastFetched.odometer).toBeDefined();
  });

  it("leaves an endpoint the grant cannot read for a day instead of failing the pass", async () => {
    fake.failures.push({ match: "/location/", status: 403, body: '{"error":{"message":"Access Denied"}}' });
    await poll();
    expect(await lastError()).toBeNull();
    expect((await pollState()).missingUntil.location).toBeGreaterThan(Date.now() + 23 * 60 * MIN);
    // A parked car comes back at the parked pace, not every minute for the endpoint it may not read.
    expect((await dueIn())!).toBeGreaterThan(9 * MIN);
  });

  it("hands the state machine nothing from a pass that read nothing, and says why", async () => {
    await poll();
    const before = await unchangedByAPass();
    for (const match of ["/state", "/engine-status"]) {
      for (let i = 0; i < 3; i++) fake.failures.push({ match, status: 503, body: "{}" });
    }
    await rewind(10 * MIN);
    await poll();
    expect(await lastError()).toContain("did not answer");
    expect(await unchangedByAPass()).toEqual(before);
  });

  it("adds no energy for the stretch a charge's power could not be read", async () => {
    await poll();
    fake.set({ cable: "CONNECTED", charging: "CHARGING", chargeType: "AC", powerKw: 11 });
    await rewind(10 * MIN);
    await poll();
    expect(await carState()).toBe("charging");
    // The Energy API's quota runs out mid-charge; the engine status still answers every ten minutes.
    fake.quota.energy = 0;
    for (let i = 0; i < 3; i++) {
      await rewind(10 * MIN);
      await poll();
    }
    const state = await pollState();
    expect(state.quotaUntil.energy).toBeGreaterThan(Date.now());
    expect(state.session?.energyKwh).toBe(0);
  });

  it("refuses the commands a Volvo does not declare", async () => {
    await poll();
    const refused = { ok: false, reason: "EVBook only reads this car; it sends it no commands" };
    expect(await vehicle().wake()).toEqual(refused);
    expect(await vehicle().sendDestination("Berlin")).toEqual(refused);
    expect(await vehicle().suspendLogging()).toEqual(refused);
  });
});
