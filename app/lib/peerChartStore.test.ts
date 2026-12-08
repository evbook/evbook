import { describe, expect, it } from "bun:test";
import { DEFAULT_PEER_CHART, PEER_CHARTS, peerChartFromStored } from "./peerChartStore";

/**
 * `peerChartFromStored` takes the raw string rather than reading storage
 * itself, as `driveChartFromStored` does: the value is arbitrary browser text.
 */
describe("restoring how the comparison is drawn", () => {
  it("gives back what was saved", () => {
    expect(peerChartFromStored("spread")).toBe("spread");
    expect(peerChartFromStored("time")).toBe("time");
  });

  it("opens on the default when there is nothing stored, or nothing it knows", () => {
    for (const raw of [null, "", "histogram", '"time"', "{}"]) expect(peerChartFromStored(raw)).toBeNull();
    expect(PEER_CHARTS).toContain(DEFAULT_PEER_CHART);
  });
});
