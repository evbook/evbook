import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { resetLoggedCar } from "../../../test/seed";
import { eventLog, parseCursor } from "./timeline";

const CAR_ID = 47;
const T = 1_780_000_000_000;

describe("event log pages", () => {
  beforeEach(async () => {
    await resetLoggedCar(CAR_ID);
  });

  it("pages through events that share a start, in order, losing none", async () => {
    for (let i = 0; i < 5; i++) {
      await env.DB.prepare("INSERT INTO drives (car_id, start_date_at, end_date_at, distance) VALUES (?, ?, ?, 1)")
        .bind(CAR_ID, T, T + 600_000)
        .run();
    }
    const ids = (
      await env.DB.prepare("SELECT id FROM drives WHERE car_id = ? ORDER BY id DESC").bind(CAR_ID).all<{ id: number }>()
    ).results.map((r) => r.id);

    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page = await eventLog(env.DB, {
        carId: CAR_ID,
        from: T - 1,
        to: T + 1,
        kinds: ["drive", "charge", "sleep", "offline", "update"],
        limit: 1,
        cursor: cursor ? parseCursor(cursor)! : undefined,
        preferredRange: "rated",
      });
      seen.push(...page.events.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor);
    expect(seen).toEqual(ids);
  });
});
