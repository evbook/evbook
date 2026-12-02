import { env, runInDurableObject } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { clearDurableObject, resetCar } from "../../test/db";
import { authed, login } from "../../test/http";

/** HTTP tests for the vehicle list, live summaries and the logging switches. */

const CAR_ID = 43;

describe("cars and summaries", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("lists cars", async () => {
    const cookie = await login();
    const body = (await (await authed(cookie, "/api/v1/cars")).json()) as unknown[];
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: CAR_ID, vin: "VIN1", name: "Bro", logged: true });
  });

  /** A VIN EVBook cannot decode: the card and Settings read the provider's own details. */
  it("lists a Volvo's details from its latest kept answer, and none for a car without", async () => {
    const cookie = await login();
    const before = (await (await authed(cookie, "/api/v1/cars")).json()) as { details: unknown }[];
    expect(before[0]!.details).toBeNull();

    const answer = (modelYear: number, driveType: string) =>
      JSON.stringify({
        data: {
          modelYear,
          descriptions: { model: "XC40" },
          specifications: {
            driveType,
            enginePowerKw: 300,
            firstRegistrationDate: "2021-12-10T00:00:00",
            numberOfSeats: 5,
          },
        },
      });
    const insert =
      "INSERT INTO provider_snapshots (car_id, endpoint, fetched_at, checked_at, fingerprint, payload) VALUES (?, 'details', ?, ?, ?, ?)";
    await env.DB.prepare(insert).bind(CAR_ID, 1000, 1000, "a", answer(2021, "FWD")).run();
    await env.DB.prepare(insert).bind(CAR_ID, 2000, 2000, "b", answer(2022, "AWD")).run();

    const body = (await (await authed(cookie, "/api/v1/cars")).json()) as { details: unknown }[];
    expect(body[0]!.details).toEqual({
      modelYear: 2022,
      driveType: "AWD",
      enginePowerKw: 300,
      batteryCapacityKwh: null,
      firstRegistration: "2021-12-10",
      colour: null,
      seats: 5,
      curbWeightKg: null,
      grossWeightKg: null,
    });
  });

  /** The overview shows only the cars being logged, and reads this to know which. */
  it("says a car is not logged once its switch is off", async () => {
    const cookie = await login();
    await env.DB.prepare("UPDATE car_settings SET enabled = 0 WHERE car_id = ?").bind(CAR_ID).run();

    const body = (await (await authed(cookie, "/api/v1/cars")).json()) as unknown[];
    expect(body[0]).toMatchObject({ id: CAR_ID, logged: false });
  });

  /** An import creates the car before its settings, and left join keeps it listed. */
  it("lists a car with no settings row, as not logged", async () => {
    const cookie = await login();
    await env.DB.prepare("DELETE FROM car_settings WHERE car_id = ?").bind(CAR_ID).run();

    const body = (await (await authed(cookie, "/api/v1/cars")).json()) as { id: number; logged: boolean }[];
    expect(body).toHaveLength(1);
    expect(body[0]).toMatchObject({ id: CAR_ID, logged: false });
  });

  it("lists the account's cars on discover, without switching on a car the owner switched off", async () => {
    const newVin = "5YJ3E7EB0LF000430";
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.includes("/token")) {
        return Response.json({ access_token: "access-1", refresh_token: "refresh-1", expires_in: 28_800 });
      }
      if (url.includes("/api/1/products")) {
        return Response.json({
          response: [
            { id: 10, vehicle_id: 20, vin: "VIN1", display_name: "Bro" },
            { id: 4300, vehicle_id: 4301, vin: newVin, display_name: "New one" },
          ],
        });
      }
      throw new Error(`unexpected request to ${url}`);
    });
    const auth = () => env.AUTH_DO.getByName("default");
    let addedId: number | null = null;
    try {
      await clearDurableObject(auth);
      // Signed in straight on the actor: the sign-in route would switch every car on.
      expect((await auth().signIn("access-0", "refresh-0")).ok).toBe(true);
      await env.DB.prepare("UPDATE car_settings SET enabled = 0 WHERE car_id = ?").bind(CAR_ID).run();

      const cookie = await login();
      const res = await authed(cookie, "/api/v1/cars/discover", { method: "POST" });
      expect(res.status).toBe(200);
      const cars = (await res.json()) as { id: number; vin: string; name: string | null; logged: boolean }[];
      addedId = cars.find((car) => car.vin === newVin)?.id ?? null;

      expect(cars.map((car) => [car.vin, car.name, car.logged])).toEqual([
        ["VIN1", "Bro", false],
        [newVin, "New one", true],
      ]);
      // The new car is set polling; the switched-off one's actor is not woken to poll it.
      const alarmOf = (id: number) =>
        runInDurableObject(env.VEHICLE_DO.getByName(`car:${id}`), (_instance, state) => state.storage.getAlarm());
      expect(await alarmOf(addedId!)).not.toBeNull();
      expect(await alarmOf(CAR_ID)).toBeNull();
    } finally {
      // The new car's actor was set going; stop it before it polls.
      if (addedId !== null) await clearDurableObject(() => env.VEHICLE_DO.getByName(`car:${addedId}`));
      await clearDurableObject(auth);
      vi.restoreAllMocks();
    }
  });

  it("returns an empty summary list before any car has been polled", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/summaries");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual([]);
  });

  it("refuses to suspend a car that is not being logged", async () => {
    const cookie = await login();
    const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/logging/suspend`, { method: "PUT" });
    expect(res.status).toBe(412);
    expect((await res.json()) as { message: string }).toHaveProperty("message");
  });

  it("validates the car id on logging routes", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars/nope/logging/resume", { method: "PUT" })).status).toBe(400);
  });

  it("404s a car id no car has, without reaching an actor for it", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars/424242/summary")).status).toBe(404);
    expect((await authed(cookie, "/api/v1/cars/424242/logging/resume", { method: "PUT" })).status).toBe(404);
    expect((await authed(cookie, "/api/v1/cars/424242/wake", { method: "POST" })).status).toBe(404);
  });

  it("validates the car id on command routes", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars/nope/wake", { method: "POST" })).status).toBe(400);
    expect((await authed(cookie, "/api/v1/cars/nope/navigation", { method: "POST" })).status).toBe(400);
    expect((await authed(cookie, "/api/v1/cars/-1/logging/resume", { method: "PUT" })).status).toBe(400);
    expect((await authed(cookie, "/api/v1/cars/0/summary")).status).toBe(400);
  });

  it("refuses to wake a car that is not being logged", async () => {
    const cookie = await login();
    const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/wake`, { method: "POST" });
    expect(res.status).toBe(412);
    expect((await res.json()) as { message: string }).toHaveProperty("message");
  });

  it("rejects a navigation request without a destination", async () => {
    const cookie = await login();
    for (const body of [undefined, "{}", '{"destination":"   "}', '{"destination":42}', "not json"]) {
      const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/navigation`, { method: "POST", body });
      expect(res.status).toBe(400);
    }
  });

  it("passes a navigation refusal through as a 412", async () => {
    const cookie = await login();
    const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/navigation`, {
      method: "POST",
      body: JSON.stringify({ destination: "Berliner Str. 1" }),
    });
    expect(res.status).toBe(412);
    expect((await res.json()) as { message: string }).toHaveProperty("message");
  });
});
