import type { StateTimelineDto, UpdateDto } from "@shared/api-types";
import { mergeSpans, totalsFor, type Span, type TimelineState } from "../../../core/stateTimeline";
import { STALE_MS } from "../dataHealth";
import { carClause } from "../clauses";
import type { SqlDatabase } from "../../../platform/ports";

/** What the car was doing: the state band, and its software updates. */

/**
 * What the car was doing over a window: the online/asleep/offline spans from
 * `states`, with driving, charging and updating punched in on top. The
 * precedence rules live in core/stateTimeline; this only fetches the rows.
 */
export async function stateTimeline(
  db: SqlDatabase,
  opts: { carId: number; from: number; to: number; now: number },
): Promise<StateTimelineDto> {
  const { carId, from, to } = opts;
  // An unfinished span runs up to the present, never past it: the car is not
  // driving into the future just because the window ends there.
  const openEnd = Math.min(to, opts.now);

  /** Rows from one table that overlap the window, open-ended ones included. */
  const overlapping = async (
    table: string,
    state: TimelineState | null,
    /**
     * Cap on how long an *unfinished* row may be drawn for. The overlays outrank
     * the base states, so one drive a dying Worker left open would otherwise
     * paint every month since as driving and hide the charges underneath it —
     * which is precisely what it did. Past the cap the row is a fault rather
     * than a span, so the band falls back to what `states` recorded and the
     * Diagnostics card is left to report it. State spans have no cap: being
     * asleep for a fortnight is a fact, not a fault.
     */
    maxOpenMs?: number,
    /**
     * Leave out reconstructed rows. Their span is the whole gap nobody saw — a
     * drive that took twenty minutes somewhere in a ten-hour outage — and
     * painting it would claim ten hours of driving. The band keeps what was
     * observed (the car read as offline), and the event log lists the drive.
     */
    observedOnly = false,
  ): Promise<Span[]> => {
    const rows = await db
      .prepare(
        `SELECT ${state ? "NULL AS state" : "state"}, start_date_at, end_date_at FROM ${table}
         WHERE car_id = ?1 AND start_date_at < ?3 AND COALESCE(end_date_at, ?3) >= ?2${observedOnly ? " AND reconstructed = 0" : ""}`,
      )
      .bind(carId, from, to)
      .all<{ state: string | null; start_date_at: number; end_date_at: number | null }>();

    return rows.results
      .map((r) => ({
        state: (state ?? (r.state as TimelineState)) as TimelineState,
        from: r.start_date_at,
        to: r.end_date_at ?? (maxOpenMs === undefined ? openEnd : Math.min(openEnd, r.start_date_at + maxOpenMs)),
      }))
      .filter((s) => s.to > s.from);
  };

  const [base, drives, charges, updates] = await Promise.all([
    overlapping("states", null),
    overlapping("drives", "driving", STALE_MS, true),
    overlapping("charging_processes", "charging", STALE_MS, true),
    overlapping("updates", "updating", STALE_MS),
  ]);

  const spans = mergeSpans([...base, ...drives, ...charges, ...updates], from, to);

  return {
    from,
    to,
    spans,
    totals: totalsFor(spans, from, to),
    current: await currentState(db, carId, opts.now),
  };
}

/**
 * The state the car is in right now. Read from the open-ended rows directly
 * rather than from the band, so it stays correct when the window is historical.
 *
 * Overlays older than `STALE_MS` are not consulted: "driving, for 8 weeks" is not
 * the state the car is in, it is a row that never got an end, and answering with
 * it would go on hiding whatever the car is actually doing.
 */
async function currentState(db: SqlDatabase, carId: number, now: number): Promise<StateTimelineDto["current"]> {
  const open = await Promise.all(
    (
      [
        ["updates", "updating"],
        ["drives", "driving"],
        ["charging_processes", "charging"],
      ] as const
    ).map(async ([table, state]) => {
      const row = await db
        .prepare(
          `SELECT start_date_at FROM ${table} WHERE car_id = ? AND end_date_at IS NULL
             AND start_date_at >= ?
           ORDER BY start_date_at DESC LIMIT 1`,
        )
        .bind(carId, now - STALE_MS)
        .first<{ start_date_at: number }>();
      return row ? { state: state as TimelineState, since: row.start_date_at } : null;
    }),
  );

  // In precedence order, so the first open overlay wins.
  const overlay = open.find((o) => o !== null);
  if (overlay) return overlay;

  const row = await db
    .prepare(
      `SELECT state, start_date_at FROM states WHERE car_id = ? AND end_date_at IS NULL
       ORDER BY start_date_at DESC LIMIT 1`,
    )
    .bind(carId)
    .first<{ state: string; start_date_at: number }>();
  return row ? { state: row.state as TimelineState, since: row.start_date_at } : null;
}

/** Software update history. */
export async function updateHistory(db: SqlDatabase, carId?: number): Promise<UpdateDto[]> {
  const car = carClause(carId);
  const rows = await db
    .prepare(
      `SELECT id, car_id, start_date_at, end_date_at, version FROM updates
       WHERE end_date_at IS NOT NULL${car.sql} ORDER BY end_date_at DESC LIMIT 100`,
    )
    .bind(...car.params)
    .all<{ id: number; car_id: number; start_date_at: number; end_date_at: number; version: string | null }>();

  return rows.results.map((r, index, all) => {
    // The same car's previous install: with every car listed, the next row may be another's.
    const previous = all.slice(index + 1).find((p) => p.car_id === r.car_id);
    return {
      id: r.id,
      carId: r.car_id,
      startAt: r.start_date_at,
      endAt: r.end_date_at,
      version: r.version,
      daysSincePrevious: previous ? (r.end_date_at - previous.end_date_at) / 86_400_000 : null,
    };
  });
}
