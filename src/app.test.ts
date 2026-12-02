import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import { runScheduled } from "./app";
import type { AppEnv } from "./platform/env";

/**
 * The cron's isolation: a car whose actor throws, or a sweep job that fails,
 * is logged and passed over — the cars and jobs after it still run.
 */

afterEach(() => vi.restoreAllMocks());

/** A database that lists two due cars and fails every other statement. */
function failingEnv(polled: number[], statements: string[]): AppEnv {
  const statement = (sql: string) => {
    statements.push(sql);
    const fail = async () => {
      throw new Error(`no database here: ${sql.slice(0, 40)}`);
    };
    return {
      bind: () => statement(sql),
      all: sql.includes("FROM cars c JOIN car_settings")
        ? async () => ({
            results: [
              { id: 1, next_due_at: null, enabled: 1 },
              { id: 2, next_due_at: null, enabled: 1 },
            ],
          })
        : fail,
      first: fail,
      run: fail,
      raw: fail,
    };
  };
  return {
    DEMO: "",
    NOMINATIM_HOST: "",
    DB: { prepare: statement, batch: async () => [] },
    actors: {
      vehicle: (id: number) => ({
        pollDue: async () => {
          if (id === 1) throw new Error("car 1's actor is broken");
          polled.push(id);
        },
      }),
    },
  } as unknown as AppEnv;
}

describe("runScheduled", () => {
  it("polls the other cars when one car's actor throws, and runs every sweep job", async () => {
    spyOn(console, "error").mockImplementation(() => {});
    spyOn(console, "warn").mockImplementation(() => {});
    spyOn(globalThis, "fetch").mockImplementation(async () => {
      throw new Error("offline");
    });
    const polled: number[] = [];
    const statements: string[] = [];
    // On the hour, so the ten-minute sweep runs too.
    await runScheduled(failingEnv(polled, statements), Date.UTC(2026, 0, 1, 12, 0));
    expect(polled).toEqual([2]);
    // Every job before it failed against this database, and the last one still ran.
    expect(statements.some((sql) => sql.includes("login_failures"))).toBe(true);
  });
});
