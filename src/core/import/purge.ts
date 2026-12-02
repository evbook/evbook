import type { SqlDatabase } from "../../platform/ports";

/** Children before parents, and positions after the sessions that point at them. */
const PURGE_ORDER = ["charges", "charging_processes", "positions", "drives", "states", "updates"] as const;

/** Rows one purge statement deletes. */
const PURGE_CHUNK = 20_000;

/**
 * Removes everything one import brought, a chunk at a time, and then its
 * bookkeeping row. Returns whether it finished; call again until it does.
 */
export async function purgeImport(
  db: SqlDatabase,
  importId: number,
  stopAfter: () => boolean = () => false,
): Promise<{ done: boolean; deleted: number }> {
  let deleted = 0;
  for (const table of PURGE_ORDER) {
    for (;;) {
      const result = await db
        .prepare(`DELETE FROM ${table} WHERE id IN (SELECT id FROM ${table} WHERE import_id = ? LIMIT ${PURGE_CHUNK})`)
        .bind(importId)
        .run();
      const changes = result.meta?.changes ?? 0;
      deleted += changes;
      if (changes < PURGE_CHUNK) break;
      if (stopAfter()) return { done: false, deleted };
    }
  }
  await db.prepare("DELETE FROM imports WHERE id = ?").bind(importId).run();
  return { done: true, deleted };
}
