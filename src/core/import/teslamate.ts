import { Repo } from "../../db/repo";
import { readTeslaMateCars, TESLAMATE_TABLES, type TeslaMateCar } from "./adapters/teslamate";
import { resolveCar } from "./car";
import { CopyColumns, copyEvents } from "./pgdump";
import { purgeImport } from "./purge";
import { emptyCounts, TableWriter, type CarPlan, type Table, type TeslaMateState } from "./teslamateWriter";
import type { DirectControl, DirectImporter, DirectOptions, DirectProgress } from "./direct";
import type { ImportBundle } from "./types";
import type { SqlDatabase } from "../../platform/ports";

/**
 * Writes a TeslaMate backup straight into EVBook's tables.
 *
 * Why not replay it like Tessie? A Tessie export is raw samples, so the live
 * state machine has to find the drives and charges in it. A TeslaMate backup
 * already holds them — finished, with TeslaMate's own boundaries, totals,
 * geofences and, above all, the costs the owner typed in — in tables EVBook's
 * schema was modelled on. Re-deriving them from positions would throw that away
 * and still not land on the same drives. So rows are mapped column by column.
 *
 * What makes it work inside a Worker, against a backup that can be a gigabyte
 * of SQL:
 *
 * - **Streaming, several passes.** The dump is never held in memory. Rows refer
 *   to other tables (a position to its drive, a charge to its session), and
 *   pg_dump writes tables in name order — `charges` before
 *   `charging_processes` — so a table is only written once the tables it refers
 *   to are done, and the file is read again for what had to wait. A standard
 *   backup takes three passes; the order is never assumed.
 * - **A cursor of plain data.** The state is which tables are done, which one
 *   is under way and how many of its rows are written, plus the id maps for
 *   drives and charging sessions (thousands, not millions). Each slice streams
 *   from the start, skips what is done without parsing it, and stops after any
 *   committed batch — so stopping and resuming is always safe.
 * - **Few round trips.** Positions and charges go in as multi-row INSERTs with
 *   literal values (D1 allows 100 bound parameters, a third of a position
 *   row), several statements per batch.
 *
 * Semantics, per car:
 *
 * - Only history from **before EVBook's first reading** of the car is taken:
 *   an event that started at or after it, or ran past it, is skipped as
 *   overlapping; an event TeslaMate never finished (no end date) is skipped as
 *   unfinished. Both are counted.
 * - Every row carries the `imports` row it came from, so **re-importing
 *   replaces** the previous TeslaMate import of that car (it is purged first),
 *   and **deleting an import** removes exactly what it brought.
 * - Addresses and geofences are shared reference data, not history: addresses
 *   are deduplicated on their OSM id, geofences matched by name and place, and
 *   neither is removed with an import.
 */

/** What has to be written before a table can be — its references. */
const DEPENDS: Record<Table, Table[]> = {
  addresses: [],
  geofences: [],
  drives: ["addresses", "geofences"],
  charging_processes: ["addresses", "geofences"],
  states: [],
  updates: [],
  positions: ["drives"],
  charges: ["charging_processes"],
};

/** Rough share of the work each table is, for the progress bar. */
const WEIGHT: Record<Table, number> = {
  addresses: 0.02,
  geofences: 0.01,
  drives: 0.04,
  charging_processes: 0.03,
  states: 0.03,
  updates: 0.01,
  positions: 0.66,
  charges: 0.2,
};

// ---- preparing ----

/**
 * Reads the cars, matches each to an EVBook car by VIN (creating it when there
 * is none), and opens a bookkeeping row per car. Cheap: the cars sit near the
 * top of the backup.
 */
async function prepare(db: SqlDatabase, bundle: ImportBundle, options: DirectOptions): Promise<TeslaMateState> {
  const all = await readTeslaMateCars(bundle);
  if (all.length === 0) throw new Error("the backup holds no cars — is this a TeslaMate database dump?");

  let chosen: TeslaMateCar[] = all.filter((car) => car.vin);
  for (const car of all) {
    if (!car.vin) options.warn?.(`TeslaMate car ${car.id} (${car.name ?? "unnamed"}) has no VIN and was left out`);
  }
  if (options.vin) {
    const vin = options.vin.toUpperCase();
    chosen = chosen.filter((car) => car.vin === vin);
    if (chosen.length === 0) throw new Error(`the backup holds no car with VIN ${options.vin}`);
  }
  if (options.carId !== undefined && chosen.length !== 1) {
    throw new Error(
      `the backup holds ${chosen.length} cars (${chosen.map((car) => car.vin).join(", ")}) — ` +
        "say which one by VIN rather than by car",
    );
  }
  if (chosen.length === 0) throw new Error("no car in the backup has a VIN to match");

  const now = Date.now();
  const cars: CarPlan[] = [];
  const purge: number[] = [];
  for (const car of chosen) {
    const resolved = await resolveCar(db, {
      carId: options.carId,
      vin: car.vin,
      name: car.name ?? options.carName ?? undefined,
    });
    const created = resolved.how === "created";
    if (created) {
      // Fill in what TeslaMate knew about the car; the VIN decode left the rest.
      await db
        .prepare(
          "UPDATE cars SET model = COALESCE(?, model), trim_badging = ?, marketing_name = ?, exterior_color = ?, " +
            "wheel_type = ?, spoiler_type = ? WHERE id = ?",
        )
        .bind(
          car.model,
          car.trimBadging,
          car.marketingName,
          car.exteriorColor,
          car.wheelType,
          car.spoilerType,
          resolved.carId,
        )
        .run();
    }
    const prior = await db
      .prepare("SELECT id FROM imports WHERE car_id = ? AND source = 'teslamate' ORDER BY id")
      .bind(resolved.carId)
      .all<{ id: number }>();
    purge.push(...prior.results.map((row) => row.id));

    const row = await db
      .prepare(
        "INSERT INTO imports (car_id, source, label, status, created_at) VALUES (?, 'teslamate', ?, 'importing', ?) RETURNING id",
      )
      .bind(resolved.carId, options.label, now)
      .first<{ id: number }>();
    cars.push({ tmId: car.id, carId: resolved.carId, vin: car.vin!, importId: row!.id, cutoffAt: null, created });
  }

  if (purge.length > 0) {
    options.warn?.("an earlier TeslaMate import of the same car is replaced by this one");
    await db
      .prepare(`UPDATE imports SET status = 'deleting' WHERE id IN (${purge.map(() => "?").join(", ")})`)
      .bind(...purge)
      .run();
  }

  return {
    phase: "purge",
    label: options.label,
    since: options.since ?? null,
    until: options.until ?? null,
    cars,
    purge,
    done: [],
    current: null,
    passes: 0,
    addresses: {},
    geofences: {},
    drives: {},
    processes: {},
    processCars: {},
    blocks: {},
    counts: emptyCounts(),
    carCounts: {},
  };
}

/**
 * EVBook's first reading of the car: the earliest thing it holds for it, from
 * the live logger or an earlier import of another kind. Earlier TeslaMate
 * imports of the car have been purged by the time this runs.
 */
async function firstReading(db: SqlDatabase, carId: number): Promise<number | null> {
  const row = await db
    .prepare(
      `SELECT MIN(t) AS first FROM (
         SELECT MIN(date_at) AS t FROM positions WHERE car_id = ?1
         UNION ALL SELECT MIN(start_date_at) FROM drives WHERE car_id = ?1
         UNION ALL SELECT MIN(start_date_at) FROM charging_processes WHERE car_id = ?1
         UNION ALL SELECT MIN(start_date_at) FROM states WHERE car_id = ?1
       )`,
    )
    .bind(carId)
    .first<{ first: number | null }>();
  return row?.first ?? null;
}
// ---- the slices ----

async function slice(
  db: SqlDatabase,
  bundle: ImportBundle,
  state: TeslaMateState,
  control: DirectControl,
): Promise<{ state: TeslaMateState; done: boolean }> {
  // Mutated in place, and only ever to what is committed: the cursor, the id
  // maps and the counts all move when a batch lands. So if a slice throws, the
  // state as it stands is still the truth to resume from.

  while (state.phase === "purge") {
    const next = state.purge[0];
    if (next === undefined) {
      for (const car of state.cars) {
        car.cutoffAt = await firstReading(db, car.carId);
        await db.prepare("UPDATE imports SET cutoff_at = ? WHERE id = ?").bind(car.cutoffAt, car.importId).run();
      }
      state.phase = "tables";
      break;
    }
    const result = await purgeImport(db, next, control.stopAfter);
    state.counts.replacedRows += result.deleted;
    if (!result.done) return { state, done: false };
    state.purge.shift();
    if (control.stopAfter()) return { state, done: false };
  }

  while (state.phase === "tables") {
    const finished = await pass(db, bundle, state, control);
    if (!finished) return { state, done: false };
    if (state.done.length === TESLAMATE_TABLES.length) state.phase = "finish";
    if (control.stopAfter()) return { state, done: false };
  }

  if (state.phase === "finish") {
    await finish(db, state);
    state.phase = "done";
  }
  return { state, done: true };
}

/**
 * One stream through the backup, writing every table whose references are
 * already in place. Returns true when the pass is over, false when it stopped
 * for the budget.
 */
async function pass(
  db: SqlDatabase,
  bundle: ImportBundle,
  state: TeslaMateState,
  control: DirectControl,
): Promise<boolean> {
  const path = (await bundle.entries())[0]?.path;
  if (!path) throw new Error("the backup is empty");

  const isDone = (table: Table) => state.done.includes(table);
  const ready = (table: Table) => !isDone(table) && DEPENDS[table].every(isDone);
  /** Blocks this stream has gone past without finishing. */
  const passed = new Set<Table>();
  const seen = new Set<Table>();
  const doneAtStart = state.done.length;
  const rowsAtStart = state.current?.rows ?? 0;

  /** Cannot be finished in this stream: its block has gone by, or a reference cannot be. */
  const blocked = (table: Table): boolean =>
    passed.has(table) || DEPENDS[table].some((dep) => !isDone(dep) && blocked(dep));
  /**
   * Nothing left that has to happen in this stream: everything remaining is
   * blocked, or is a leaf — needs nothing, and nothing waits on it — that can
   * as well be written by the stream that has to run anyway for a blocked one.
   */
  const passCanEnd = () => {
    const remaining = TESLAMATE_TABLES.filter((table) => !isDone(table));
    if (remaining.length === 0) return true;
    const anotherPass = remaining.some(blocked);
    const leaf = (table: Table) =>
      DEPENDS[table].length === 0 && !remaining.some((other) => DEPENDS[other].includes(table));
    return remaining.every((table) => blocked(table) || (anotherPass && leaf(table)));
  };

  let writer: TableWriter | null = null;
  let stopped = false;
  let endedEarly = false;
  state.passes++;

  /** Whether this stream writes a table's block, as it reaches it. */
  const writes = (table: Table) => ready(table) && (state.current === null || state.current.table === table);
  const events = copyEvents(bundle.lines(path), {
    // Asked as each block begins, so a table whose references finish earlier
    // in this stream is decoded, and one still blocked — `charges` on the first
    // pass, hundreds of thousands of rows — is passed over unparsed.
    tables: {
      has: (table: string) => (TESLAMATE_TABLES as readonly string[]).includes(table) && writes(table as Table),
    } as ReadonlySet<string>,
    skip: state.current ? { table: state.current.table, rows: state.current.rows } : undefined,
  });

  for await (const event of events) {
    const table = event.header.table as Table;
    if (!TESLAMATE_TABLES.includes(table)) continue;

    if (event.kind === "start") {
      seen.add(table);
      const at = control.position?.() ?? null;
      if (at !== null && !state.blocks[table]) state.blocks[table] = { start: at, end: null };
      // One table at a time holds the cursor. A table left part-way by an
      // earlier slice resumes later in this stream, so another that becomes
      // ready before it waits for the next stream rather than take its place.
      if (writes(table)) {
        if (state.current === null) state.current = { table, rows: 0 };
        writer = new TableWriter(db, state, table, new CopyColumns(event.header), control.batchRows);
      }
      continue;
    }

    if (event.kind === "row") {
      if (!writer) continue;
      await writer.add(event.fields);
      if (writer.committed && control.stopAfter()) {
        stopped = true;
        break;
      }
      continue;
    }

    // The end of a block.
    const at = control.position?.() ?? null;
    const block = state.blocks[table];
    if (block && at !== null) block.end ??= at;
    if (writer) {
      await writer.flush();
      state.done.push(table);
      state.current = null;
      writer = null;
      if (control.stopAfter()) {
        stopped = true;
        break;
      }
    } else if (!isDone(table)) {
      passed.add(table);
    }
    if (passCanEnd()) {
      endedEarly = true;
      break;
    }
  }

  // The cursor already sits after the last committed batch.
  if (stopped) return false;

  // A table a whole stream never met is not in the backup (an old schema, say):
  // there is nothing to write for it. Only a stream that reached the end knows.
  if (!endedEarly) {
    for (const table of TESLAMATE_TABLES) {
      if (isDone(table) || seen.has(table)) continue;
      state.done.push(table);
      control.warn?.(`the backup has no ${table} table`);
    }
  }

  const remaining = TESLAMATE_TABLES.length - state.done.length;
  if (remaining > 0 && state.done.length === doneAtStart && (state.current?.rows ?? 0) === rowsAtStart) {
    throw new Error(
      `the backup could not be read in full — ${TESLAMATE_TABLES.filter((table) => !isDone(table)).join(", ")} ` +
        "never became importable",
    );
  }
  return true;
}
// ---- finishing ----

/**
 * What only makes sense once everything is in: drive endpoints and charge
 * locations as EVBook position ids, the car's efficiency from the imported
 * sessions, and the bookkeeping rows.
 */
async function finish(db: SqlDatabase, state: TeslaMateState): Promise<void> {
  for (const car of state.cars) {
    const counts = state.carCounts[String(car.importId)] ?? emptyCounts();
    await db.batch([
      // A drive's ends are its first and last positions, as TeslaMate has them.
      db
        .prepare(
          "UPDATE drives SET " +
            "start_position_id = (SELECT id FROM positions p WHERE p.drive_id = drives.id ORDER BY date_at ASC LIMIT 1), " +
            "end_position_id = (SELECT id FROM positions p WHERE p.drive_id = drives.id ORDER BY date_at DESC LIMIT 1) " +
            "WHERE import_id = ?",
        )
        .bind(car.importId),
      // TeslaMate records a position as a session starts; take the last one at
      // or before the start.
      db
        .prepare(
          "UPDATE charging_processes SET position_id = (SELECT id FROM positions p WHERE p.car_id = ? " +
            "AND p.date_at <= charging_processes.start_date_at ORDER BY p.date_at DESC LIMIT 1) WHERE import_id = ?",
        )
        .bind(car.carId, car.importId),
      db
        .prepare(
          "UPDATE imports SET status = 'done', counts = ?, first_at = ?, last_at = ?, finished_at = ? WHERE id = ?",
        )
        .bind(JSON.stringify(counts), counts.firstAt, counts.lastAt, Date.now(), car.importId),
    ]);
    await new Repo(db, car.carId).recalculateEfficiency();
  }
  // Imported drives arrive with fresh ids above wherever the origin sweep has
  // reached; send it back to the top, as a Tessie import does.
  // The hidden-event sweep (db/hiddenEvents.ts) waits for it, then walks all
  // of history again: the imported span has gaps of its own.
  await db.prepare("UPDATE settings SET drive_origin_swept_before = NULL, gaps_swept_until = NULL WHERE id = 1").run();
}

// ---- reporting ----

function progress(state: TeslaMateState, position: number | null, size: number | null): DirectProgress {
  const counts = state.counts;
  let fraction = 0;
  for (const table of state.done) fraction += WEIGHT[table];
  const current = state.current?.table;
  if (current && !state.done.includes(current) && position !== null && size) {
    const block = state.blocks[current];
    if (block) {
      const end = block.end ?? size;
      const share = end > block.start ? Math.min(1, Math.max(0, (position - block.start) / (end - block.start))) : 0;
      fraction += WEIGHT[current] * share;
    }
  }
  if (state.phase === "purge") fraction = 0;
  return {
    fraction: state.phase === "done" ? 1 : Math.min(0.99, fraction),
    stage:
      state.phase === "purge"
        ? "removing the previous import"
        : state.phase === "tables"
          ? (state.current?.table.replace("_", " ") ?? "reading the backup")
          : null,
    carIds: state.cars.map((car) => car.carId),
    vins: state.cars.map((car) => car.vin),
    firstAt: counts.firstAt,
    lastAt: counts.lastAt,
    rows:
      counts.drives +
      counts.chargingProcesses +
      counts.charges +
      counts.positions +
      counts.states +
      counts.updates +
      counts.addresses,
    positions: counts.positions,
    drives: counts.drives,
    chargingProcesses: counts.chargingProcesses,
    charges: counts.charges,
    states: counts.states,
    distanceKm: Math.round(counts.distanceKm * 100) / 100,
    energyAddedKwh: Math.round(counts.energyAddedKwh * 100) / 100,
    replacedRows: counts.replacedRows,
    skipped: { overlapping: counts.skippedOverlapping, unfinished: counts.skippedUnfinished },
    cutoffs: state.cars.map((car) => ({ carId: car.carId, vin: car.vin, cutoffAt: car.cutoffAt })),
  };
}

export const teslamateImporter: DirectImporter<TeslaMateState> = {
  prepare,
  slice,
  progress,
  // Every committed batch moves one of these, and nothing else is committed.
  checkpoint: (state) => ({
    cursor: JSON.stringify([state.phase, state.purge, state.done, state.current, state.passes]),
    importIds: state.cars.map((car) => car.importId),
  }),
};
