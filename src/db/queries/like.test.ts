import { describe, expect, it } from "bun:test";
import { DatabaseSync } from "node:sqlite";
import { LIKE_CONTAINS, containsPattern } from "./like";

describe("containsPattern", () => {
  it("finds the text anywhere, taking % and _ literally", () => {
    const db = new DatabaseSync(":memory:");
    const matches = (label: string, search: string) =>
      db.prepare(`SELECT ? ${LIKE_CONTAINS} AS hit`).get(label, containsPattern(search)) as { hit: number };
    expect(matches("Supercharger Berlin", "berlin").hit).toBe(1);
    expect(matches("Charged to 50%", "50%").hit).toBe(1);
    expect(matches("Charged to 500 km", "50%").hit).toBe(0);
    expect(matches("a_b", "a_b").hit).toBe(1);
    expect(matches("axb", "a_b").hit).toBe(0);
    expect(matches("C:\\path", "\\").hit).toBe(1);
  });
});
