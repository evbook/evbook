import { describe, expect, it } from "bun:test";
import { carClause, rangeColumns } from "./clauses";

describe("rangeColumns", () => {
  it("reads the rated columns unless ideal is preferred", () => {
    expect(rangeColumns("rated", "d")).toEqual({ start: "d.start_rated_range_km", end: "d.end_rated_range_km" });
    expect(rangeColumns("ideal", "cp")).toEqual({ start: "cp.start_ideal_range_km", end: "cp.end_ideal_range_km" });
  });
});

describe("carClause", () => {
  it("adds nothing when every car is wanted", () => {
    expect(carClause(undefined)).toEqual({ sql: "", params: [] });
    expect(carClause(undefined, "d")).toEqual({ sql: "", params: [] });
  });

  it("filters on the car, qualified by the alias when one is given", () => {
    expect(carClause(7)).toEqual({ sql: " AND car_id = ?", params: [7] });
    expect(carClause(7, "d")).toEqual({ sql: " AND d.car_id = ?", params: [7] });
  });
});
