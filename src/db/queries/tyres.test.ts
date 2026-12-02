import { describe, expect, it } from "bun:test";
import { TYRE_RANGES } from "./tyres";

describe("tyre pressure ranges", () => {
  it("spans a whole number of buckets, so every point starts its own bucket", () => {
    for (const { spanMs, bucketMs } of Object.values(TYRE_RANGES)) {
      expect(spanMs % bucketMs).toBe(0);
    }
  });
});
