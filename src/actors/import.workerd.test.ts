import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { ImportActor } from "./import";
import { memoryBundle } from "../core/import/bundle";
import { runImport } from "../core/import/index";
import { TESSIE_VIN, tessieCsvFiles, tessieZip } from "../../test/tessie-export";
import { NEW_DUMP } from "../../test/teslamate-dump";
import type { AppEnv } from "../platform/env";
import type { ActorStorage, SqlDatabase, SqlStatement } from "../platform/ports";

/**
 * The import actor on its own, with what a Durable Object only does at the worst
 * moment made to happen on cue: a slice awaits the database, and in that await a
 * cancel or a discard runs, or the database call fails. src/do/import.workerd.test.ts
 * covers the job end to end through the real Durable Object.
 */

/** Storage as a Durable Object keeps it: values copied in and out, one alarm. */
function memoryStorage() {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    get: async (key: string) => structuredClone(data.get(key)),
    put: async (key: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof key === "string" ? { [key]: value } : key;
      for (const [name, entry] of Object.entries(entries)) data.set(name, structuredClone(entry));
    },
    delete: async (keys: string | string[]) => {
      const list = typeof keys === "string" ? [keys] : keys;
      const deleted = list.filter((name) => data.delete(name)).length;
      return typeof keys === "string" ? deleted > 0 : deleted;
    },
    deleteAll: async () => data.clear(),
    list: async ({ prefix }: { prefix: string }) =>
      new Map(
        [...data].filter(([name]) => name.startsWith(prefix)).map(([name, value]) => [name, structuredClone(value)]),
      ),
    getAlarm: async () => alarm,
    setAlarm: async (at: number) => {
      alarm = at;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
  return { storage: storage as unknown as ActorStorage, data, alarm: () => alarm };
}

/** The real D1, with `before` run ahead of every round trip. */
function hookedDatabase(db: SqlDatabase, before: () => Promise<void>): SqlDatabase {
  const inner = Symbol("inner");
  const wrap = (statement: SqlStatement): SqlStatement =>
    ({
      [inner]: statement,
      bind: (...values: unknown[]) => wrap(statement.bind(...values)),
      first: async (column?: string) => {
        await before();
        return column === undefined ? statement.first() : statement.first(column);
      },
      run: async () => {
        await before();
        return statement.run();
      },
      all: async () => {
        await before();
        return statement.all();
      },
      raw: async (options?: { columnNames?: boolean }) => {
        await before();
        return statement.raw(options as never);
      },
    }) as unknown as SqlStatement;
  return {
    prepare: (sql: string) => wrap(db.prepare(sql)),
    batch: async (statements: SqlStatement[]) => {
      await before();
      return db.batch(statements.map((s) => (s as unknown as Record<symbol, SqlStatement>)[inner] ?? s));
    },
    exec: async (sql: string) => {
      await before();
      return db.exec(sql);
    },
  } as unknown as SqlDatabase;
}

/**
 * An actor whose database calls can be interfered with: `onCall` sees every
 * round trip's number, counted from when it was set.
 */
function world() {
  const memory = memoryStorage();
  let calls = 0;
  let onCall: ((call: number) => Promise<void>) | null = null;
  const db = hookedDatabase(env.DB, async () => {
    calls++;
    if (onCall) await onCall(calls);
  });
  const appEnv = { DB: db, NOMINATIM_HOST: env.NOMINATIM_HOST, IMPORT_TICK_DELAY_MS: "3600000" } as AppEnv;
  const actor = new ImportActor(memory.storage, appEnv);
  return {
    actor,
    memory,
    interfere(hook: ((call: number) => Promise<void>) | null) {
      calls = 0;
      onCall = hook;
    },
  };
}

async function upload(actor: ImportActor, label: string, bytes: Uint8Array): Promise<void> {
  const id = await actor.begin(label);
  expect(await actor.append(id, 0, bytes)).toBe(true);
  const started = await actor.start({ carName: "Bro" });
  expect(started.phase).toBe("importing");
}

/** Fires alarms the way the runtime would, until the job stops asking for one. */
async function runToCompletion(w: ReturnType<typeof world>, limit = 60): Promise<void> {
  for (let i = 0; i < limit && w.memory.alarm() !== null; i++) {
    if ((await w.actor.status())?.phase !== "importing") return;
    await w.actor.alarm().catch(() => {});
  }
}

async function count(table: string): Promise<number> {
  const row = await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>();
  return row!.n;
}

async function totals() {
  const drives = await env.DB.prepare(
    "SELECT COUNT(*) AS n, ROUND(SUM(distance), 2) AS km, SUM(duration_min) AS minutes FROM drives",
  ).first<Record<string, number>>();
  const charging = await env.DB.prepare(
    "SELECT COUNT(*) AS n, ROUND(SUM(charge_energy_added), 2) AS added FROM charging_processes",
  ).first<Record<string, number>>();
  return {
    drives,
    charging,
    positions: await count("positions"),
    charges: await count("charges"),
    states: await count("states"),
  };
}

const TABLES = ["charges", "charging_processes", "positions", "drives", "states", "updates", "imports", "cars"];

beforeEach(async () => {
  for (const table of TABLES) await env.DB.prepare(`DELETE FROM ${table}`).run();
});

describe("an upload in parts", () => {
  it("takes a part once, however many requests bring it", async () => {
    const w = world();
    const id = await w.actor.begin("x.zip");
    const part = new Uint8Array([1, 2, 3]);
    // Both requests passed the route's offset check before either was read;
    // their appends then reach the actor one after the other.
    expect(await w.actor.append(id, 0, part)).toBe(true);
    expect(await w.actor.append(id, 0, part)).toBe(false);
    expect(await w.actor.uploadedBytes()).toBe(3);
  });

  it("keeps a part still streaming after a cancel out of the next upload", async () => {
    const w = world();
    const old = await w.actor.begin("old.zip");
    await w.actor.discard();
    await w.actor.begin("new.zip");
    expect(await w.actor.append(old, 0, new Uint8Array([9]))).toBe(false);
    expect(await w.actor.uploadedBytes()).toBe(0);
  });
});

describe("starting an import", () => {
  it("stays cancelled when cancelled while it was starting", async () => {
    const w = world();
    const id = await w.actor.begin(`${TESSIE_VIN}.zip`);
    await w.actor.append(id, 0, await tessieZip(1));
    w.interfere(async (call) => {
      if (call === 1) await w.actor.cancel();
    });
    const job = await w.actor.start({ carName: "Bro" });
    w.interfere(null);
    expect(job.phase).toBe("cancelled");
    expect((await w.actor.status())!.phase).toBe("cancelled");
  });
});

describe("a slice interrupted by the user", () => {
  it("stays cancelled when the slice it interrupted then fails", async () => {
    const w = world();
    await upload(w.actor, `${TESSIE_VIN}.zip`, await tessieZip(21));

    w.interfere(async (call) => {
      if (call !== 40) return;
      await w.actor.cancel();
      throw new Error("D1 went away");
    });
    await w.actor.alarm();
    w.interfere(null);

    const job = await w.actor.status();
    expect(job!.phase).toBe("cancelled");
    // The one alarm left is the upload's expiry, not a retry of the slice.
    expect(w.memory.alarm()).toBe(job!.uploadExpiresAt);
  });

  it("leaves nothing behind when discarded mid-slice", async () => {
    const w = world();
    await upload(w.actor, `${TESSIE_VIN}.zip`, await tessieZip(21));

    w.interfere(async (call) => {
      if (call === 40) await w.actor.discard();
    });
    await w.actor.alarm();
    w.interfere(null);

    expect(await w.actor.status()).toBeNull();
    expect(w.memory.data.size).toBe(0);
    expect(w.memory.alarm()).toBeNull();
  });

  it("leaves nothing behind when a direct import is discarded mid-slice", async () => {
    const w = world();
    await upload(w.actor, "teslamate.bck", new TextEncoder().encode(NEW_DUMP));

    w.interfere(async (call) => {
      if (call === 5) await w.actor.discard();
    });
    await w.actor.alarm();
    w.interfere(null);

    expect(await w.actor.status()).toBeNull();
    expect(w.memory.data.size).toBe(0);
    expect(w.memory.alarm()).toBeNull();
  });
});

describe("a slice that fails partway", () => {
  it("is retried without writing its rows twice", async () => {
    const w = world();
    await upload(w.actor, `${TESSIE_VIN}.zip`, await tessieZip(21));

    // Deep into the first slice, after it has written drives, positions and a
    // charging session, the database fails once.
    let failed = false;
    w.interfere(async (call) => {
      if (failed || call !== 300) return;
      failed = true;
      throw new Error("D1 went away");
    });
    await runToCompletion(w);
    expect(failed).toBe(true);
    expect((await w.actor.status())!.phase).toBe("done");
    const retried = await totals();

    // The same export in one pass, never interrupted.
    for (const table of TABLES) await env.DB.prepare(`DELETE FROM ${table}`).run();
    await runImport({ db: env.DB, bundle: memoryBundle(`${TESSIE_VIN}.zip`, tessieCsvFiles(21)), carName: "Bro" });
    expect(retried).toEqual(await totals());
  });

  it("is retried without writing its rows twice when a direct slice is killed before saving its state", async () => {
    const w = world();
    await upload(w.actor, "teslamate.bck", new TextEncoder().encode(NEW_DUMP));
    const before = structuredClone(w.memory.data.get("direct"));

    // The slice commits its drives, then dies: an eviction or a deploy, so its
    // state is never saved — not even by the `finally` that a mere throw runs.
    let killed = false;
    w.interfere(async () => {
      if (killed || (await count("drives")) === 0) return;
      killed = true;
      throw new Error("evicted");
    });
    await w.actor.alarm();
    w.interfere(null);
    expect(killed).toBe(true);
    w.memory.data.set("direct", before);

    await runToCompletion(w);
    expect((await w.actor.status())!.phase).toBe("done");
    const retried = await totals();

    for (const table of TABLES) await env.DB.prepare(`DELETE FROM ${table}`).run();
    await runImport({ db: env.DB, bundle: memoryBundle("teslamate.bck", { "teslamate.bck": NEW_DUMP }) });
    expect(retried).toEqual(await totals());
  });

  it("keeps rows dated after the job started — the live logger's, not the attempt's", async () => {
    const w = world();
    await upload(w.actor, `${TESSIE_VIN}.zip`, await tessieZip(21));
    const carId = (await w.actor.status())!.carId!;

    let failed = false;
    w.interfere(async (call) => {
      if (failed || call !== 300) return;
      failed = true;
      // A live sample lands while the slice runs, then the slice fails.
      await env.DB.prepare("INSERT INTO positions (car_id, date_at, latitude, longitude) VALUES (?, ?, 52.5, 13.4)")
        .bind(carId, Date.now())
        .run();
      throw new Error("D1 went away");
    });
    await w.actor.alarm();
    await w.actor.alarm(); // the retry, which clears the failed attempt's rows
    w.interfere(null);

    const live = await env.DB.prepare("SELECT COUNT(*) AS n FROM positions WHERE car_id = ? AND date_at > ?")
      .bind(carId, Date.now() - 60_000)
      .first<{ n: number }>();
    expect(live!.n).toBe(1);
  });
});
