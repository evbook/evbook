import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { CarSettingsDto, GlobalSettingsDto, SessionInfo } from "@shared/api-types";
import { resetCar } from "../../test/db";
import { authed, login } from "../../test/http";

/** HTTP tests for the global and per-car settings endpoints. */

const CAR_ID = 42;

describe("global settings", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("returns defaults", async () => {
    const cookie = await login();
    const body = (await (await authed(cookie, "/api/v1/settings")).json()) as GlobalSettingsDto;
    expect(body).toMatchObject({
      unitOfLength: "km",
      unitOfTemperature: "C",
      preferredRange: "rated",
      currency: "EUR",
      // The test pool binds an R2 bucket; storing in it is still opt-in.
      documentStorage: "database",
      documentBucket: "r2",
      mcp: false,
    });
  });

  it("turns the MCP server on and off, and the session follows", async () => {
    const cookie = await login();
    const session = async () => ((await (await authed(cookie, "/api/v1/session")).json()) as SessionInfo).mcp;
    try {
      const on = await authed(cookie, "/api/v1/settings", { method: "PUT", body: JSON.stringify({ mcp: true }) });
      expect(((await on.json()) as GlobalSettingsDto).mcp).toBe(true);
      expect(await session()).toBe(true);
      const off = await authed(cookie, "/api/v1/settings", { method: "PUT", body: JSON.stringify({ mcp: false }) });
      expect(((await off.json()) as GlobalSettingsDto).mcp).toBe(false);
      expect(await session()).toBeUndefined();
    } finally {
      await env.DB.prepare("UPDATE settings SET mcp_enabled = 0 WHERE id = 1").run();
    }
  });

  it("round-trips the currency", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ currency: "USD" }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as GlobalSettingsDto).currency).toBe("USD");
    await env.DB.prepare("UPDATE settings SET currency = 'EUR' WHERE id = 1").run();
  });

  it("falls back when the column holds a code the app does not know", async () => {
    // The column carries no CHECK (SQLite cannot add one), so a hand-edited or
    // future value must not reach the formatter, which throws on a bad code.
    await env.DB.prepare("UPDATE settings SET currency = 'XYZ' WHERE id = 1").run();
    try {
      const cookie = await login();
      const body = (await (await authed(cookie, "/api/v1/settings")).json()) as GlobalSettingsDto;
      expect(body.currency).toBe("EUR");
    } finally {
      // The settings row is a singleton the whole suite shares, and `resetCar`
      // does not touch it.
      await env.DB.prepare("UPDATE settings SET currency = 'EUR' WHERE id = 1").run();
    }
  });

  it("applies a partial update and leaves the rest alone", async () => {
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ unitOfLength: "mi" }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as GlobalSettingsDto;
    expect(body.unitOfLength).toBe("mi");
    expect(body.unitOfTemperature).toBe("C");
  });

  it("tells the untouched UTC default apart from a chosen zone", async () => {
    const cookie = await login();
    const read = async () => (await (await authed(cookie, "/api/v1/settings")).json()) as GlobalSettingsDto;
    try {
      // A fresh install: the column default, which nobody picked.
      expect(await read()).toMatchObject({ timezone: "UTC", timezoneChosen: false });

      // Saving UTC on purpose is a choice, and it must stick as one.
      const res = await authed(cookie, "/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ timezone: "UTC" }),
      });
      expect(((await res.json()) as GlobalSettingsDto).timezoneChosen).toBe(true);

      // Any other zone counts as chosen even without the flag — an install from
      // before the column, or the demo's seed.
      await env.DB.prepare("UPDATE settings SET timezone = 'Europe/Moscow', timezone_chosen = 0 WHERE id = 1").run();
      expect(await read()).toMatchObject({ timezone: "Europe/Moscow", timezoneChosen: true });
    } finally {
      await env.DB.prepare("UPDATE settings SET timezone = 'UTC', timezone_chosen = 0 WHERE id = 1").run();
    }
  });

  it("rejects invalid values", async () => {
    const cookie = await login();
    for (const patch of [
      { unitOfLength: "parsecs" },
      { preferredRange: "vibes" },
      { timezone: "" },
      // A zone the runtime cannot format in would fail every page that buckets by day.
      { timezone: "Mars/Olympus_Mons" },
      // Sent to the geocoder as a header: a language tag and nothing else.
      { geocodeLanguage: "en\r\nX: 1" },
      { geocodeLanguage: "en;q=1" },
      { currency: "doubloons" },
      { currency: "eur" },
    ]) {
      const res = await authed(cookie, "/api/v1/settings", { method: "PUT", body: JSON.stringify(patch) });
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
  });

  it("accepts a language tag with a region", async () => {
    const cookie = await login();
    try {
      const res = await authed(cookie, "/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ geocodeLanguage: "pt-BR" }),
      });
      expect(res.status).toBe(200);
      expect(((await res.json()) as GlobalSettingsDto).geocodeLanguage).toBe("pt-BR");
    } finally {
      await env.DB.prepare("UPDATE settings SET geocode_language = 'en' WHERE id = 1").run();
    }
  });

  it("reprices sessions at places without a zone of their own when the account's zone changes", async () => {
    const cookie = await login();
    const place = await env.DB.prepare(
      "INSERT INTO geofences (name, latitude, longitude, radius, inserted_at, updated_at) " +
        "VALUES ('Home', 52.5, 13.4, 100, 0, 0) RETURNING id",
    ).first<{ id: number }>();
    try {
      // A figure priced under the old zone; the place has no tariff now, so a
      // repricing clears it.
      const session = await env.DB.prepare(
        "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, geofence_id, cost_cents, cost_source) " +
          "VALUES (?, 1000, 2000, ?, 999, 'tariff') RETURNING id",
      )
        .bind(CAR_ID, place!.id)
        .first<{ id: number }>();
      const res = await authed(cookie, "/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ timezone: "Europe/Berlin" }),
      });
      expect(res.status).toBe(200);
      const after = await env.DB.prepare("SELECT cost_cents, cost_stale FROM charging_processes WHERE id = ?")
        .bind(session!.id)
        .first<{ cost_cents: number | null; cost_stale: number }>();
      expect(after).toEqual({ cost_cents: null, cost_stale: 0 });
    } finally {
      await env.DB.prepare("DELETE FROM charging_processes WHERE geofence_id = ?").bind(place!.id).run();
      await env.DB.prepare("DELETE FROM geofences WHERE id = ?").bind(place!.id).run();
    }
  });

  it("recalculates efficiency when the preferred range changes", async () => {
    const cookie = await login();
    // Eight comparable sessions imply 0.15 kWh per ideal-range km.
    for (let i = 0; i < 8; i++) {
      await env.DB.prepare(
        "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, charge_energy_added, duration_min, " +
          "end_battery_level, start_ideal_range_km, end_ideal_range_km) VALUES (?, ?, ?, 15, 60, 80, 100, 200)",
      )
        .bind(CAR_ID, Date.now() + i * 1000, Date.now() + i * 1000 + 60_000)
        .run();
    }
    // Rated ranges are absent, so efficiency is unknown until we switch.
    const before = await env.DB.prepare("SELECT efficiency FROM cars WHERE id = ?")
      .bind(CAR_ID)
      .first<{ efficiency: number | null }>();
    expect(before?.efficiency).toBeNull();

    const res = await authed(cookie, "/api/v1/settings", {
      method: "PUT",
      body: JSON.stringify({ preferredRange: "ideal" }),
    });
    expect(res.status).toBe(200);
    const after = await env.DB.prepare("SELECT efficiency FROM cars WHERE id = ?")
      .bind(CAR_ID)
      .first<{ efficiency: number | null }>();
    expect(after?.efficiency).toBeCloseTo(0.15, 5);
  });
});

describe("car settings", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("returns the per-car defaults", async () => {
    const cookie = await login();
    const body = (await (await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`)).json()) as CarSettingsDto;
    expect(body).toMatchObject({
      carId: CAR_ID,
      enabled: true,
      suspendMin: 21,
      suspendAfterIdleMin: 15,
      reqNotUnlocked: false,
    });
  });

  it("round-trips booleans and numbers", async () => {
    const cookie = await login();
    const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
      method: "PUT",
      body: JSON.stringify({ reqNotUnlocked: true, suspendMin: 30, freeSupercharging: true }),
    });
    const body = (await res.json()) as CarSettingsDto;
    expect(body).toMatchObject({ reqNotUnlocked: true, suspendMin: 30, freeSupercharging: true });
  });

  it("round-trips the as-new capacity pick, and null hands it back to the VIN", async () => {
    const cookie = await login();
    const set = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
      method: "PUT",
      body: JSON.stringify({ usableWhenNewKwh: 74 }),
    });
    expect(((await set.json()) as CarSettingsDto).usableWhenNewKwh).toBe(74);

    const clear = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
      method: "PUT",
      body: JSON.stringify({ usableWhenNewKwh: null }),
    });
    expect(((await clear.json()) as CarSettingsDto).usableWhenNewKwh).toBeNull();
  });

  it("rejects an implausible as-new capacity", async () => {
    const cookie = await login();
    for (const usableWhenNewKwh of [5, 400]) {
      const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
        method: "PUT",
        body: JSON.stringify({ usableWhenNewKwh }),
      });
      expect(res.status, String(usableWhenNewKwh)).toBe(400);
    }
  });

  it("rejects sleep timings outside the safe range", async () => {
    const cookie = await login();
    for (const patch of [{ suspendMin: 1 }, { suspendMin: 500 }, { suspendAfterIdleMin: 0 }]) {
      const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
        method: "PUT",
        body: JSON.stringify(patch),
      });
      expect(res.status, JSON.stringify(patch)).toBe(400);
    }
  });

  it("404s for an unknown car", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars/424242/settings")).status).toBe(404);
    const res = await authed(cookie, "/api/v1/cars/424242/settings", {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(404);
  });

  it("reprices the car's Supercharger sessions when free Supercharging is switched on", async () => {
    const cookie = await login();
    const session = await env.DB.prepare(
      "INSERT INTO charging_processes (car_id, start_date_at, end_date_at, cost_cents, cost_source) " +
        "VALUES (?, 1000, 2000, 999, 'tariff') RETURNING id",
    )
      .bind(CAR_ID)
      .first<{ id: number }>();
    try {
      await env.DB.prepare(
        "INSERT INTO charges (charging_process_id, date_at, charge_energy_added, charger_power, ideal_battery_range_km, " +
          "fast_charger_present, fast_charger_type) VALUES (?, 1500, 10, 120, 300, 1, 'Tesla')",
      )
        .bind(session!.id)
        .run();
      const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
        method: "PUT",
        body: JSON.stringify({ freeSupercharging: true }),
      });
      expect(res.status).toBe(200);
      const after = await env.DB.prepare("SELECT cost_cents FROM charging_processes WHERE id = ?")
        .bind(session!.id)
        .first<{ cost_cents: number | null }>();
      expect(after?.cost_cents).toBe(0);
    } finally {
      await env.DB.prepare("DELETE FROM charges WHERE charging_process_id = ?").bind(session!.id).run();
    }
  });

  it("rejects a non-numeric car id", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars/abc/settings")).status).toBe(400);
  });

  it("stops the logging loop when a car is disabled", async () => {
    const cookie = await login();
    await authed(cookie, `/api/v1/cars/${CAR_ID}/logging/resume`, { method: "PUT" });
    const res = await authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, {
      method: "PUT",
      body: JSON.stringify({ enabled: false }),
    });
    expect(res.status).toBe(200);
    expect(((await res.json()) as CarSettingsDto).enabled).toBe(false);
  });
});
