import { describe, expect, it } from "bun:test";
import { createChartPrefsStore } from "./chartPrefsStore";

/**
 * The parsing rules are covered per chart (driveChartStore, chargeChartStore);
 * these cover what is shared: an axis is only one of the store's own, and a
 * browser that refuses storage reads as nothing remembered.
 */

const store = createChartPrefsStore("test.chart", ["a", "b"], ["time", "soc"]);

describe("createChartPrefsStore", () => {
  it("refuses an axis that belongs to another chart", () => {
    expect(store.fromStored(JSON.stringify({ series: ["a"], xAxis: "distance" }))).toBeNull();
    expect(store.fromStored(JSON.stringify({ series: ["a"], xAxis: "soc" }))).toEqual({ series: ["a"], xAxis: "soc" });
  });

  it("reads as nothing remembered, and saves without throwing, when storage is refused", () => {
    // No `window` here, as in a browser with site data blocked.
    expect(store.read()).toBeNull();
    expect(() => store.save({ series: ["b"], xAxis: "time" })).not.toThrow();
  });
});
