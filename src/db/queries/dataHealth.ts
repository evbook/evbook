import type { DataHealthDto, TruncatedSessionDto } from "@shared/api-types";
import { oneLine } from "./address";
import { END_LABEL as DRIVE_END_LABEL, END_REGION as DRIVE_END_REGION, JOINS as DRIVE_JOINS } from "./drives";
import { JOINS as CHARGE_JOINS, LABEL as CHARGE_LABEL, REGION as CHARGE_REGION } from "./charges";
import type { SqlDatabase } from "../../platform/ports";

/**
 * What the database has to say about itself. Two questions, both asked when
 * something feels wrong rather than as part of using the app: is everything in
 * here that should be, and is anything half-written?
 *
 * TeslaMate answers the first with a PostgreSQL dashboard full of shared buffers
 * and `pg_stat_statements`, none of which exists on D1. The part worth keeping is
 * the row counts, so they are here, beside the sessions that never got an end —
 * which is a fault a stopped import, a mid-import upgrade or an evicted Worker can
 * all leave behind, and which nothing else in the app would tell you about.
 */

/**
 * Tables the export offers, in the order the card lists them.
 *
 * With a car named, the counts and the export both narrow to it by `carRows`, so
 * the number beside a download is the number of rows in it.
 */
export const COUNTED_TABLES = [
  "cars",
  "drives",
  "charging_processes",
  "charges",
  "positions",
  "states",
  "updates",
  "addresses",
  "geofences",
] as const;

export type CountedTable = (typeof COUNTED_TABLES)[number];

/**
 * The condition that keeps one car's rows of a table, with the car bound as `?3`
 * (the export binds its paging values first).
 *
 * Charges have no car of their own; they go by their session. Addresses are a
 * shared geocoding cache, so a car's are the ones its drives and charges point
 * at. Places are not narrowed: they are defined once for every car, and a car
 * that never parked at one still has it, so they have no condition (`null`).
 */
export function carRows(table: CountedTable): string | null {
  switch (table) {
    case "cars":
      return "id = ?3";
    case "charges":
      return "charging_process_id IN (SELECT id FROM charging_processes WHERE car_id = ?3)";
    case "addresses":
      return `id IN (SELECT start_address_id FROM drives WHERE car_id = ?3
                     UNION SELECT end_address_id FROM drives WHERE car_id = ?3
                     UNION SELECT address_id FROM charging_processes WHERE car_id = ?3)`;
    case "geofences":
      return null;
    default:
      return "car_id = ?3";
  }
}

/**
 * Longer than this open without a sample, and a drive, charge or install is not
 * still happening. Measured from the last sample (see `lastHeard`), not the
 * start: a Level 1 charge runs for two days, sampled all the while.
 *
 * Exported because three places have to agree on it: this card, the sweep that
 * closes what it finds (`db/repair`), and the History band, which must not let a
 * row this old go on painting itself over the present (`queries/stats/states`).
 */
export const STALE_MS = 24 * 3_600_000;

/**
 * When an open span last heard from the car: its newest sample, or its start if
 * it has none. An install has no samples of its own, so it is its start.
 */
function lastHeard(table: string, alias: string): string {
  if (table === "drives") {
    return `COALESCE((SELECT MAX(date_at) FROM positions WHERE drive_id = ${alias}.id), ${alias}.start_date_at)`;
  }
  if (table === "charging_processes") {
    return `COALESCE((SELECT MAX(date_at) FROM charges WHERE charging_process_id = ${alias}.id), ${alias}.start_date_at)`;
  }
  return `${alias}.start_date_at`;
}

/** Something newer has started in the same table for the same car. */
function superseded(table: string, alias: string): string {
  return `EXISTS (SELECT 1 FROM ${table} n
        WHERE n.car_id = ${alias}.car_id AND n.start_date_at > ${alias}.start_date_at)`;
}

/**
 * The rule for an abandoned span — shared by this card and the sweep that closes
 * what it finds (`db/repair`), which must never disagree: open, and either
 * superseded in its own table or, with `staleAfter`, silent since before the
 * cutoff bound as `?1`. See `branch` below for why both tests exist.
 */
export function abandoned(table: string, alias: string, staleAfter = true): string {
  const stale = staleAfter ? ` OR ${lastHeard(table, alias)} < ?1` : "";
  return `${alias}.end_date_at IS NULL AND (${superseded(table, alias)}${stale})`;
}

/** At most this many listed; the count says how many there really are. */
const LIST_LIMIT = 20;

interface TruncatedRow {
  kind: TruncatedSessionDto["kind"];
  id: number;
  car_id: number;
  start_at: number;
  label: string | null;
  is_last: number;
}

/**
 * One branch of the union, per table that records spans.
 *
 * The test for "left behind" is that something newer exists in the *same* table,
 * not in any table. Per-table is the exact rule: a second drive starting means the
 * first should have been closed, whereas during a live drive the open `states` row
 * that opened when the car woke is perfectly correct and merely older.
 *
 * `staleAfter` is the second test, for the case where the abandoned row is also the
 * newest one — a Worker that died mid-drive leaves nothing after it. State spans opt
 * out: being asleep for a fortnight is not a fault, and `states_one_open_per_car`
 * means an open state row is by construction the only one, so it is always current.
 * A *closed* state row after an open one is still possible, which is what an import
 * replaying history over a live gap would leave, and that is what the first test
 * catches.
 */
function branch(opts: {
  kind: TruncatedSessionDto["kind"];
  table: string;
  alias: string;
  joins?: string;
  label: string;
  staleAfter: boolean;
}): string {
  const { alias } = opts;
  return `SELECT '${opts.kind}' AS kind, ${alias}.id AS id, ${alias}.car_id AS car_id,
                 ${alias}.start_date_at AS start_at, ${opts.label} AS label,
                 CASE WHEN ${superseded(opts.table, alias)} THEN 0 ELSE 1 END AS is_last
          FROM ${opts.table} ${alias} ${opts.joins ?? ""}
          WHERE ${abandoned(opts.table, alias, opts.staleAfter)}`;
}

/** `AND car_id = ?` for each branch, or nothing when every car is wanted. */
function carClause(alias: string, carId: number | undefined): string {
  return carId === undefined ? "" : ` AND ${alias}.car_id = ?2`;
}

export async function dataHealth(db: SqlDatabase, carId?: number, now = Date.now()): Promise<DataHealthDto> {
  /*
    One row of scalar subqueries, not nine statements and not a nine-arm union.
    D1 refuses a compound SELECT of more than five terms — `too many terms in
    compound SELECT` — which is far below SQLite's own default of 500, so the
    obvious `SELECT 'drives', COUNT(*) FROM drives UNION ALL …` is not available
    here. Correlated scalar subqueries have no such limit.
  */
  const where = (table: CountedTable) => {
    const rows = carId === undefined ? null : carRows(table);
    return rows === null ? "" : ` WHERE ${rows}`;
  };
  const counts = db
    .prepare(
      `SELECT ${COUNTED_TABLES.map((table) => `(SELECT COUNT(*) FROM ${table}${where(table)}) AS "${table}"`).join(", ")}`,
    )
    // `carRows` names the car `?3`, after the export's two paging values.
    .bind(...(carId === undefined ? [] : [null, null, carId]))
    .first<Record<string, number>>();

  /*
    The newest sample, and how it is found matters. `MAX(date_at)` with no car to
    pin it cannot use `positions_car_id_date_at` — the index is on (car_id, date_at)
    — so it was a second full scan of the biggest table in the database, on top of
    the counts above. Nor is the last row by id the newest: an import writes years
    of history after live logging began. So each car's newest, one index seek per
    car, and the latest of those. With a car to pin, `MAX` uses the index directly.
  */
  const sample =
    carId === undefined
      ? db
          .prepare("SELECT MAX((SELECT MAX(date_at) FROM positions p WHERE p.car_id = c.id)) AS at FROM cars c")
          .first<{ at: number | null }>()
      : db
          .prepare("SELECT MAX(date_at) AS at FROM positions WHERE car_id = ?")
          .bind(carId)
          .first<{ at: number | null }>();

  // Four arms, and D1 allows five. A fifth table that records spans would need
  // this split into two queries rather than a fifth branch.
  const branches = [
    branch({
      kind: "drive",
      table: "drives",
      alias: "d",
      joins: DRIVE_JOINS,
      // One column here: a diagnostics row has nowhere to weight the town apart.
      label: oneLine(DRIVE_END_LABEL, DRIVE_END_REGION),
      staleAfter: true,
    }) + carClause("d", carId),
    branch({
      kind: "charge",
      table: "charging_processes",
      alias: "cp",
      joins: CHARGE_JOINS,
      label: oneLine(CHARGE_LABEL, CHARGE_REGION),
      staleAfter: true,
    }) + carClause("cp", carId),
    branch({ kind: "state", table: "states", alias: "s", label: "s.state", staleAfter: false }) + carClause("s", carId),
    branch({ kind: "update", table: "updates", alias: "up", label: "up.version", staleAfter: true }) +
      carClause("up", carId),
  ];

  // Numbered rather than positional parameters: every branch wants the same two
  // values, and repeating them four times over would be four chances to get the
  // order wrong. ?1 is the staleness cutoff, ?2 the car.
  const truncated = db
    .prepare(`SELECT * FROM (${branches.join(" UNION ALL ")}) ORDER BY start_at DESC`)
    .bind(...(carId === undefined ? [now - STALE_MS] : [now - STALE_MS, carId]))
    .all<TruncatedRow>();

  const [countRow, sampleRow, truncatedRows] = await Promise.all([counts, sample, truncated]);

  return {
    tables: COUNTED_TABLES.map((table) => ({ table, rows: countRow?.[table] ?? 0 })),
    lastSampleAt: sampleRow?.at ?? null,
    truncated: truncatedRows.results.slice(0, LIST_LIMIT).map((row) => ({
      kind: row.kind,
      id: row.id,
      carId: row.car_id,
      startAt: row.start_at,
      label: row.label,
      last: row.is_last === 1,
    })),
    truncatedCount: truncatedRows.results.length,
  };
}
