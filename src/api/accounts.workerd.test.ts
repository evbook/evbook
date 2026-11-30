import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AccountDto } from "@shared/api-types";
import { accountsForShell } from "./accounts";
import type { AppEnv } from "../platform/env";
import { clearDurableObject, clearTables } from "../../test/db";
import { authed, login } from "../../test/http";

/**
 * More than one Tesla account: each is its own auth actor with its own tokens,
 * and its cars are registered through it.
 */

const FIRST = { id: 81, vin: "5YJ3E7EB0LF000081" };
const SECOND = { id: 82, vin: "5YJ3E7EB0LF000082" };

/** A Tesla that hands every token pair a different car list. */
function fakeTesla() {
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.includes("/token")) {
      const body = String(init?.body ?? "");
      const which = body.includes("refresh-2") ? "2" : "1";
      return Response.json({ access_token: `access-${which}`, refresh_token: `refresh-${which}`, expires_in: 28_800 });
    }
    if (url.includes("/api/1/products")) {
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      const car = headers.get("authorization")?.includes("access-2") ? SECOND : FIRST;
      return Response.json({
        response: [{ id: car.id * 10, vehicle_id: car.id * 100, vin: car.vin, display_name: `Car ${car.id}` }],
      });
    }
    throw new Error(`unexpected request to ${url}`);
  });
}

beforeEach(async () => {
  vi.restoreAllMocks();
  await clearDurableObject(() => env.AUTH_DO.getByName("default"));
  // A Volvo left set up by another spec file would be listed among the accounts.
  await clearDurableObject(() => env.AUTH_DO.getByName("volvo"));
  for (const car of [FIRST, SECOND]) await clearDurableObject(() => env.VEHICLE_DO.getByName(`car:${car.id}`));
  await clearTables("accounts", "positions", "states", "charging_processes", "drives", "cars");
  const now = Date.now();
  // Ids fixed up front so the upsert lands on cars this file owns.
  for (const car of [FIRST, SECOND]) {
    await env.DB.prepare("INSERT INTO cars (id, vin, inserted_at, updated_at) VALUES (?, ?, ?, ?)")
      .bind(car.id, car.vin, now, now)
      .run();
  }
  fakeTesla();
});

afterEach(async () => {
  for (const car of [FIRST, SECOND]) await clearDurableObject(() => env.VEHICLE_DO.getByName(`car:${car.id}`));
  const rows = await env.DB.prepare("SELECT name FROM accounts").all<{ name: string }>();
  for (const row of rows.results) await clearDurableObject(() => env.AUTH_DO.getByName(row.name));
  vi.restoreAllMocks();
});

describe("the shell's view of the accounts", () => {
  it("still answers, with a notice, when one make's status cannot be read", async () => {
    const signedIn = { signedIn: true, expiresAt: null, lastRefreshAt: null, lastError: null };
    const failing = {
      DB: env.DB,
      actors: {
        auth: () => ({ status: async () => signedIn }),
        volvo: () => ({
          status: async () => {
            throw new Error("actor reset by a deploy");
          },
        }),
      },
    } as unknown as AppEnv;
    const shell = await accountsForShell(failing);
    expect(shell.connected).toBe(true);
    expect(shell.session.tesla).toEqual(signedIn);
    expect(shell.notices).toContainEqual({ text: "Could not read a car account just now", to: "/settings#accounts" });
  });
});

describe("Tesla accounts", () => {
  it("connects the original account first, then adds a second beside it", async () => {
    const cookie = await login();
    const first = await authed(cookie, "/api/v1/accounts/tesla", {
      method: "POST",
      body: JSON.stringify({ access: "a", refresh: "refresh-1" }),
    });
    expect(((await first.json()) as { account: string }).account).toBe("default");

    const second = await authed(cookie, "/api/v1/accounts/tesla", {
      method: "POST",
      body: JSON.stringify({ access: "a", refresh: "refresh-2", label: "Work" }),
    });
    const name = ((await second.json()) as { account: string }).account;
    expect(name).toMatch(/^tesla-/);

    const cars = await env.DB.prepare("SELECT id, account FROM cars ORDER BY id").all();
    expect(cars.results).toEqual([
      { id: FIRST.id, account: "default" },
      { id: SECOND.id, account: name },
    ]);
    const accounts = (await (await authed(cookie, "/api/v1/accounts")).json()) as AccountDto[];
    expect(accounts.map((a) => [a.name === name ? "second" : a.name, a.label, a.signedIn, a.cars])).toEqual([
      ["default", null, true, 1],
      ["second", "Work", true, 1],
    ]);
    // Only the original account is mirrored to the tokens table.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM tokens").first<{ n: number }>())!.n).toBeLessThanOrEqual(1);

    expect((await authed(cookie, `/api/v1/accounts/${name}`, { method: "DELETE" })).status).toBe(204);
    const after = (await (await authed(cookie, "/api/v1/accounts")).json()) as AccountDto[];
    expect(after.map((a) => a.name)).toEqual(["default"]);
    // The car and its history stay.
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM cars").first<{ n: number }>())!.n).toBe(2);
  });

  it("signs a named account back in rather than adding a third", async () => {
    const cookie = await login();
    const post = (body: Record<string, string>) =>
      authed(cookie, "/api/v1/accounts/tesla", { method: "POST", body: JSON.stringify(body) });
    await post({ access: "a", refresh: "refresh-1" });
    const name = (
      (await (await post({ access: "a", refresh: "refresh-2", label: "Work" })).json()) as { account: string }
    ).account;

    // The second account's tokens are gone, as when Tesla ends a session.
    await clearDurableObject(() => env.AUTH_DO.getByName(name));
    const lapsed = (await (await authed(cookie, "/api/v1/accounts")).json()) as AccountDto[];
    expect(lapsed.find((a) => a.name === name)).toMatchObject({
      label: "Work",
      signedIn: false,
      pending: false,
      cars: 1,
    });

    const again = await post({ access: "a", refresh: "refresh-2", account: name });
    expect(((await again.json()) as { account: string }).account).toBe(name);
    // The original account can be named too, signed in or not.
    expect(
      ((await (await post({ access: "a", refresh: "refresh-1", account: "default" })).json()) as { account: string })
        .account,
    ).toBe("default");

    const accounts = (await (await authed(cookie, "/api/v1/accounts")).json()) as AccountDto[];
    expect(accounts.map((a) => [a.name === name ? "second" : a.name, a.label, a.signedIn, a.cars])).toEqual([
      ["default", null, true, 1],
      ["second", "Work", true, 1],
    ]);

    // A name EVBook does not have is not a way to make one.
    expect((await post({ access: "a", refresh: "refresh-2", account: "tesla-nope" })).status).toBe(404);
    expect((await post({ access: "a", refresh: "refresh-2", account: "volvo" })).status).toBe(404);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n).toBe(1);
  });

  it("polls the account's cars at once after signing back in, rather than waiting out their pause", async () => {
    const cookie = await login();
    const post = (body: Record<string, string>) =>
      authed(cookie, "/api/v1/accounts/tesla", { method: "POST", body: JSON.stringify(body) });
    await post({ access: "a", refresh: "refresh-1" });

    // Signed out, the car waits five minutes between attempts, on the cron.
    const car = env.VEHICLE_DO.getByName(`car:${FIRST.id}`);
    await runInDurableObject(car, async (_instance, state) => {
      await state.storage.deleteAlarm();
      await state.storage.put("nextDueAt", Date.now() + 5 * 60_000);
    });

    await post({ access: "a", refresh: "refresh-1", account: "default" });
    const alarm = await runInDurableObject(car, (_instance, state) => state.storage.getAlarm());
    expect(alarm).not.toBeNull();
    expect(alarm! - Date.now()).toBeLessThan(5_000);
  });

  it("switches a signed-out account's cars off, and back on when it signs in again", async () => {
    const cookie = await login();
    const post = (body: Record<string, string>) =>
      authed(cookie, "/api/v1/accounts/tesla", { method: "POST", body: JSON.stringify(body) });
    const enabled = async (id: number) =>
      (await env.DB.prepare("SELECT enabled FROM car_settings WHERE car_id = ?").bind(id).first<{ enabled: number }>())!
        .enabled;
    await post({ access: "a", refresh: "refresh-1" });
    const name = ((await (await post({ access: "a", refresh: "refresh-2" })).json()) as { account: string }).account;

    expect((await authed(cookie, "/api/v1/auth/tesla", { method: "DELETE" })).status).toBe(200);
    expect(await enabled(FIRST.id)).toBe(0);
    expect((await authed(cookie, `/api/v1/accounts/${name}`, { method: "DELETE" })).status).toBe(204);
    expect(await enabled(SECOND.id)).toBe(0);

    await post({ access: "a", refresh: "refresh-1", account: "default" });
    expect(await enabled(FIRST.id)).toBe(1);
  });

  it("refuses to remove the original or the Volvo account from here", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/accounts/default", { method: "DELETE" })).status).toBe(400);
    expect((await authed(cookie, "/api/v1/accounts/volvo", { method: "DELETE" })).status).toBe(400);
    expect((await authed(cookie, "/api/v1/accounts/tesla-nope", { method: "DELETE" })).status).toBe(404);
  });

  it("refuses a body that is not an object, or tokens that are not strings, before asking Tesla", async () => {
    const cookie = await login();
    for (const body of ["null", "[]", JSON.stringify({ access: 1, refresh: 2 })]) {
      const res = await authed(cookie, "/api/v1/accounts/tesla", { method: "POST", body });
      expect(res.status, body).toBe(400);
    }
  });

  it("refuses tokens Tesla does not accept", async () => {
    vi.restoreAllMocks();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 401 }));
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/accounts/tesla", {
      method: "POST",
      body: JSON.stringify({ access: "a", refresh: "bad" }),
    });
    expect(res.status).toBe(422);
    expect((await env.DB.prepare("SELECT COUNT(*) AS n FROM accounts").first<{ n: number }>())!.n).toBe(0);
  });
});
