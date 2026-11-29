import type { PreferredRange } from "@shared/api-types";

/** The start and end range columns a drive or charge row is read by, for the user's preferred range. */
export function rangeColumns(preferred: PreferredRange, alias: string): { start: string; end: string } {
  return preferred === "ideal"
    ? { start: `${alias}.start_ideal_range_km`, end: `${alias}.end_ideal_range_km` }
    : { start: `${alias}.start_rated_range_km`, end: `${alias}.end_rated_range_km` };
}

/**
 * ` AND car_id = ?` and its parameter, or nothing when every car is wanted.
 * `alias` qualifies the column, which a query that joins another table with a
 * `car_id` of its own needs.
 */
export function carClause(carId?: number, alias?: string): { sql: string; params: number[] } {
  if (carId === undefined) return { sql: "", params: [] };
  return { sql: ` AND ${alias ? `${alias}.` : ""}car_id = ?`, params: [carId] };
}
