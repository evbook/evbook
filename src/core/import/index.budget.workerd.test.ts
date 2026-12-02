import { env } from "cloudflare:test";
import { beforeEach, describe, expect, it } from "vitest";
import { countingDatabase } from "../../../test/counting";
import { TESSIE_VIN, tessieCsvFiles } from "../../../test/tessie-export";
import { memoryBundle } from "./bundle";
import { runImport } from "./index";

/**
 * clean-room-specs/_AMENDMENTS-5 E6: an import's D1 reads grow with the
 * history, not with its square. Rows read are D1's own count (`rows_read`),
 * through a wrapped binding.
 */

async function reset() {
  for (const table of ["charges", "charging_processes", "positions", "drives", "states", "imports", "cars"]) {
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  }
}

async function rowsReadPerDay(days: number): Promise<number> {
  await reset();
  const counted = countingDatabase(env.DB);
  await runImport({ db: counted.db, bundle: memoryBundle(`${TESSIE_VIN}.zip`, tessieCsvFiles(days)), carName: "Bro" });
  return counted.count.read / days;
}

describe("import cost", () => {
  beforeEach(reset);

  it("E6: rows read per day of history grow by at most 20 % from 30 to 365 days", async () => {
    const month = await rowsReadPerDay(30);
    const quarter = await rowsReadPerDay(90);
    const year = await rowsReadPerDay(365);
    expect(year).toBeLessThanOrEqual(month * 1.2);
    expect(quarter).toBeLessThanOrEqual(month * 1.2);
  }, 300_000);
});
