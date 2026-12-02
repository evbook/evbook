import { env } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Repo } from "./repo";
import { emptyTally, tallyingDatabase } from "../actors/writeError";
import { createCharge, createPosition } from "../core/tesla/payload";
import { charging, parked } from "../../test/fixtures";

/**
 * clean-room-specs/_AMENDMENTS-1 A1 (M7 E41) on D1 itself: a reconstructed
 * session's samples belong to it, whatever rows the database already holds.
 * The same case runs on the Node SQLite adapter in `repo.events.test.ts`.
 */

const T0 = 1_700_000_000_000;
const H = 3_600_000;
const CAR_ID = 1;

beforeEach(async () => {
  vi.stubGlobal("fetch", () => Promise.reject(new Error("network disabled")));
  for (const table of ["charges", "charging_processes", "positions", "drives", "states", "cars"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
  await env.DB.prepare(
    "INSERT INTO cars (id, eid, vid, vin, name, inserted_at, updated_at) VALUES (?, 10, 20, 'VIN1', 'Bro', ?, ?)",
  )
    .bind(CAR_ID, T0, T0)
    .run();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const count = async (sql: string, ...binds: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...binds)
    .first<{ n: number }>())!.n;

describe("a session nobody saw, with history in the database", () => {
  it("E41: 3 sessions and 50 samples stored; the new session gets exactly its 2 samples, the others keep theirs", async () => {
    const r = new Repo(env.DB, CAR_ID);
    for (const [i, n] of [20, 20, 10].entries()) {
      const id = await r.openChargingProcess(T0 + i * H, createPosition(charging({ at: T0 + i * H })));
      await r.insertCharges(
        id,
        Array.from({ length: n }, (_, k) => createCharge(charging({ at: T0 + i * H + k * 60_000 }))),
      );
    }
    const before = (
      await env.DB.prepare(
        "SELECT charging_process_id AS id, COUNT(*) AS n FROM charges GROUP BY charging_process_id ORDER BY id",
      ).all<{ id: number; n: number }>()
    ).results;
    expect(await count("SELECT COUNT(*) AS n FROM charges")).toBe(50);

    await r.synthesizeChargingProcess(
      createPosition(parked({ at: T0 + 9 * H })),
      [
        createCharge(charging({ at: T0 + 9 * H, batteryLevel: 40 })),
        createCharge(charging({ at: T0 + 10 * H, batteryLevel: 60 })),
      ],
      T0 + 9 * H,
    );

    const created = (
      await env.DB.prepare("SELECT id FROM charging_processes WHERE reconstructed = 1").all<{ id: number }>()
    ).results;
    expect(created).toHaveLength(1);
    expect(await count("SELECT COUNT(*) AS n FROM charges WHERE charging_process_id = ?", created[0]!.id)).toBe(2);
    expect(await count("SELECT COUNT(*) AS n FROM charges")).toBe(52);
    const after = (
      await env.DB.prepare(
        "SELECT charging_process_id AS id, COUNT(*) AS n FROM charges WHERE charging_process_id <> ? " +
          "GROUP BY charging_process_id ORDER BY id",
      )
        .bind(created[0]!.id)
        .all<{ id: number; n: number }>()
    ).results;
    expect(after).toEqual(before);
  });

  it("review M7: a session written whole with 9 samples keeps them all, within D1's limit on bound values", async () => {
    const r = new Repo(env.DB, CAR_ID);
    const samples = Array.from({ length: 9 }, (_, k) =>
      createCharge(charging({ at: T0 + k * 60_000, batteryLevel: 40 + k, chargeEnergyAdded: k })),
    );
    await r.synthesizeChargingProcess(createPosition(parked({ at: T0 })), samples, T0);
    const session = await env.DB.prepare("SELECT id FROM charging_processes WHERE reconstructed = 1").first<{
      id: number;
    }>();
    expect(await count("SELECT COUNT(*) AS n FROM charges WHERE charging_process_id = ?", session!.id)).toBe(9);
    expect(await count("SELECT COUNT(*) AS n FROM charges")).toBe(9);
  });

  it("W1, W3: on D1 the probe rewrites one row, and a statement changing none is no store attempt", async () => {
    const tally = emptyTally();
    const db = tallyingDatabase(env.DB, () => tally);
    const r = new Repo(db, CAR_ID);
    const before = await count("SELECT COUNT(*) AS n FROM cars");
    await db.prepare("UPDATE cars SET name = name WHERE id = -1").run();
    await db.prepare("DELETE FROM positions WHERE 0").run();
    expect(tally).toEqual(emptyTally());
    await r.touchCar();
    expect(tally).toMatchObject({ stored: 1, failed: 0 });
    expect(await count("SELECT COUNT(*) AS n FROM cars")).toBe(before);
  });
});
