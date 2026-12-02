import { afterEach, describe, expect, it } from "bun:test";
import { localDb, type LocalDb } from "../../test/local-db";
import {
  DATABASE_CHECK_EVERY_MS,
  FAILED_TICK_RETRY_MS,
  afterCarAsked,
  afterFailure,
  afterQuietPoll,
  carDue,
  emptyTally,
  heldOff,
  inWriteError,
  readWriteErrorRecord,
  tallyingDatabase,
  type StoreTally,
} from "./writeError";

/** The write-error rule (clean-room-specs/_AMENDMENTS-7 W1–W4). */

const NOW = 1_700_000_000_000;
const SILENCE = 21 * 60_000;

describe("write error", () => {
  it("W2: three failed store attempts in a row enter it; before that, retries a minute apart", () => {
    let record = null;
    const retries: number[] = [];
    for (let i = 0; i < 3; i++) {
      const next = afterFailure(record, "D1_ERROR: read-only", NOW + i * 60_000, SILENCE, true);
      record = next.record;
      retries.push(next.retryMs);
    }
    expect(retries).toEqual([FAILED_TICK_RETRY_MS, FAILED_TICK_RETRY_MS, DATABASE_CHECK_EVERY_MS]);
    expect(inWriteError(record)).toBe(true);
    expect(record!.nextCarReadAt).toBe(NOW + 2 * 60_000 + SILENCE);
  });

  it("W2: whatever the error texts, the failures count together", () => {
    let record = afterFailure(null, "a", NOW, SILENCE, true).record;
    record = afterFailure(record, "b", NOW, SILENCE, true).record;
    record = afterFailure(record, "D1_ERROR: no such table", NOW, SILENCE, true).record;
    expect(inWriteError(record)).toBe(true);
    for (const message of ["c", "network connection lost"]) {
      record = afterFailure(record, message, NOW + 60_000, SILENCE, false).record;
      expect(inWriteError(record)).toBe(true);
    }
    // A failure that did not ask the car keeps the car's silence period.
    expect(record.nextCarReadAt).toBe(NOW + SILENCE);
  });

  it("W3: a probe every minute; the car once per silence period", () => {
    const record = { message: "a", count: 3, nextCarReadAt: NOW + SILENCE, nextCheckAt: NOW + 60_000 };
    expect(heldOff(record, NOW + 10_000, 30_000)).toBe(true);
    expect(heldOff(record, NOW + 31_000, 30_000)).toBe(false);
    expect(carDue(record, NOW + 60_000)).toBe(false);
    expect(carDue(record, NOW + SILENCE)).toBe(true);
    expect(afterCarAsked(record, NOW + SILENCE, SILENCE)).toMatchObject({ nextCarReadAt: NOW + 2 * SILENCE });
    expect(afterQuietPoll(record, NOW + SILENCE)).toMatchObject({
      count: 3,
      nextCheckAt: NOW + SILENCE + DATABASE_CHECK_EVERY_MS,
    });
  });

  it("M6 E60: a poll that stores nothing in write error neither ends it nor resets the count", () => {
    const record = { message: "a", count: 4, nextCarReadAt: NOW + SILENCE, nextCheckAt: NOW };
    const after = afterQuietPoll(record, NOW);
    expect(inWriteError(after)).toBe(true);
    expect(after.count).toBe(4);
    expect(after.message).toBe("a");
  });

  it("reads a stored record, and nothing else", () => {
    expect(readWriteErrorRecord({ message: "a", count: 2 })).toEqual({
      message: "a",
      count: 2,
      nextCarReadAt: null,
      nextCheckAt: null,
    });
    // A record from round 6, with its database-check flag, still reads.
    expect(readWriteErrorRecord({ message: "a", count: 3, checkFailed: true })?.count).toBe(3);
    expect(readWriteErrorRecord(undefined)).toBeNull();
    expect(readWriteErrorRecord({ count: "3" })).toBeNull();
  });
});

describe("W1: what counts as a store attempt", () => {
  let db: LocalDb;
  afterEach(() => db.close());

  function tallied(): { tally: StoreTally; run: ReturnType<typeof tallyingDatabase> } {
    db = localDb(1);
    const tally = emptyTally();
    return { tally, run: tallyingDatabase(db.db, () => tally) };
  }

  it("a write that changes a row succeeds; one that changes none is not an attempt; reads are neither", async () => {
    const { tally, run } = tallied();
    await run.prepare("SELECT COUNT(*) AS n FROM cars").first();
    await run.prepare("UPDATE cars SET name = name WHERE id = -1").run();
    await run.prepare("DELETE FROM positions WHERE 0").run();
    expect(tally).toEqual(emptyTally());
    await run.prepare("UPDATE cars SET updated_at = ? WHERE id = 1").bind(NOW).run();
    expect(tally).toMatchObject({ stored: 1, failed: 0 });
  });

  it("the cron's deadline is bookkeeping, not a store attempt", async () => {
    const { tally, run } = tallied();
    await run.prepare("UPDATE cars SET next_due_at = ? WHERE id = 1").bind(NOW).run();
    expect(tally).toEqual(emptyTally());
  });

  it("a write that throws fails, with its message; a success before it is noted", async () => {
    const { tally, run } = tallied();
    await run.prepare("UPDATE cars SET updated_at = 1 WHERE id = 1").run();
    await expect(run.prepare("INSERT INTO no_such_table (x) VALUES (1)").run()).rejects.toThrow();
    expect(tally.stored).toBe(1);
    expect(tally.failed).toBe(1);
    expect(tally.storedAtFailure).toBe(1);
    expect(tally.message).toContain("no_such_table");
  });

  it("a batch is one attempt: stored if any of it wrote a row, failed if it threw", async () => {
    const { tally, run } = tallied();
    await run.batch([
      run.prepare("UPDATE cars SET name = name WHERE id = -1"),
      run.prepare("UPDATE cars SET updated_at = 2 WHERE id = 1"),
    ]);
    expect(tally).toMatchObject({ stored: 1, failed: 0 });
    await run.batch([run.prepare("SELECT 1"), run.prepare("UPDATE cars SET name = name WHERE 0")]);
    expect(tally).toMatchObject({ stored: 1, failed: 0 });
  });

  it("a row returned from a write is a row written", async () => {
    const { tally, run } = tallied();
    const row = await run
      .prepare("INSERT INTO states (car_id, state, start_date_at) VALUES (1, 'online', ?) RETURNING id")
      .bind(NOW)
      .first();
    expect(row).not.toBeNull();
    expect(tally.stored).toBe(1);
  });
});
