import { describe, expect, it } from "bun:test";
import { z } from "zod";
import { queryNumber, routeId } from "./query";

describe("routeId", () => {
  it("reads a positive integer", () => {
    expect(routeId("1")).toBe(1);
    expect(routeId("4096")).toBe(4096);
    expect(routeId("007")).toBe(7);
    expect(routeId(String(Number.MAX_SAFE_INTEGER))).toBe(Number.MAX_SAFE_INTEGER);
  });

  it("refuses anything that is not plain digits naming a positive id", () => {
    for (const value of [undefined, "", " 5", "0", "-4", "000", "1.5", "1e3", "0x10", "abc", "9007199254740993"]) {
      expect(routeId(value), String(value)).toBeNull();
    }
  });
});

describe("queryNumber", () => {
  const schema = queryNumber(z.number().int());

  it("reads a number and refuses an empty value", () => {
    expect(schema.parse("12")).toBe(12);
    expect(schema.safeParse("").success).toBe(false);
    expect(schema.safeParse("x").success).toBe(false);
  });
});
