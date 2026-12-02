import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import type { CarSettingsDto } from "@shared/api-types";
import { resetCar } from "../../test/db";
import { authed, login } from "../../test/http";

/**
 * The sleep settings' bounds (clean-room-specs/M5 R90, E72) and the efficiency
 * re-run on a preferred-range change (M7 R19), through the route.
 */

const CAR_ID = 43;

describe("sleep settings", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("E72: 1, 500 and 0 are refused; 12, 90, 3 and 60 are accepted", async () => {
    const cookie = await login();
    const put = (patch: object) =>
      authed(cookie, `/api/v1/cars/${CAR_ID}/settings`, { method: "PUT", body: JSON.stringify(patch) });
    for (const patch of [{ suspendMin: 1 }, { suspendMin: 500 }, { suspendAfterIdleMin: 0 }, { suspendMin: 12.5 }]) {
      const res = await put(patch);
      expect(res.status, JSON.stringify(patch)).toBe(400);
      expect(((await res.json()) as { error: string }).error).toBe("invalid_request");
    }
    for (const patch of [
      { suspendMin: 12, suspendAfterIdleMin: 3 },
      { suspendMin: 90, suspendAfterIdleMin: 60 },
    ]) {
      const res = await put(patch);
      expect(res.status, JSON.stringify(patch)).toBe(200);
      expect((await res.json()) as CarSettingsDto).toMatchObject(patch);
    }
  });
});

describe("preferred range", () => {
  beforeEach(() => resetCar(CAR_ID));

  it("R19: changing it re-runs every car's efficiency before answering; setting the same value does not", async () => {
    await env.DB.prepare("UPDATE settings SET preferred_range = 'rated' WHERE id = 1").run();
    for (let i = 0; i < 8; i++) {
      await env.DB.prepare(
        "INSERT INTO charging_processes (car_id, start_date_at, charge_energy_added, duration_min, end_battery_level, " +
          "start_ideal_range_km, end_ideal_range_km) VALUES (?, ?, 15, 60, 80, 100, 200)",
      )
        .bind(CAR_ID, i * 86_400_000)
        .run();
    }
    const cookie = await login();
    const efficiency = async () =>
      (
        await env.DB.prepare("SELECT efficiency FROM cars WHERE id = ?")
          .bind(CAR_ID)
          .first<{ efficiency: number | null }>()
      )?.efficiency ?? null;
    try {
      await authed(cookie, "/api/v1/settings", { method: "PUT", body: JSON.stringify({ preferredRange: "rated" }) });
      expect(await efficiency()).toBeNull();
      const res = await authed(cookie, "/api/v1/settings", {
        method: "PUT",
        body: JSON.stringify({ preferredRange: "ideal" }),
      });
      expect(res.status).toBe(200);
      expect(await efficiency()).toBeCloseTo(0.15, 10);
    } finally {
      await env.DB.prepare("UPDATE settings SET preferred_range = 'rated' WHERE id = 1").run();
    }
  });
});
