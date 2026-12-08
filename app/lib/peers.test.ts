import { describe, expect, it } from "bun:test";
import type { PeerFigureDto } from "@shared/api-types";
import {
  chartPoints,
  difference,
  nearestIndex,
  ordinal,
  signed,
  signedPercent,
  standing,
  stripPositions,
  verdict,
} from "./peers";

const figure = (overrides: Partial<PeerFigureDto>): PeerFigureDto => ({
  value: 10,
  average: 10,
  min: 5,
  max: 15,
  count: 5,
  below: 2,
  above: 2,
  ...overrides,
});

describe("difference", () => {
  it("is a share of the average on a ratio scale and a plain gap on an interval one", () => {
    expect(difference(11, 10, "ratio")).toEqual({ kind: "relative", value: expect.closeTo(0.1) });
    expect(difference(12, 10, "interval")).toEqual({ kind: "absolute", value: 2 });
  });

  it("has nothing to say without both figures, or against an average of zero", () => {
    expect(difference(null, 10, "ratio")).toBeNull();
    expect(difference(10, null, "interval")).toBeNull();
    expect(difference(10, 0, "ratio")).toBeNull();
  });
});

describe("verdict", () => {
  it("calls the direction good or bad by the figure's better end", () => {
    expect(verdict({ kind: "relative", value: -0.2 }, "lower")).toBe("better");
    expect(verdict({ kind: "relative", value: -0.2 }, "higher")).toBe("worse");
    expect(verdict({ kind: "relative", value: 0.2 }, "higher")).toBe("better");
  });

  it("calls a small difference level, and takes no side on a figure with no better end", () => {
    expect(verdict({ kind: "relative", value: 0.01 }, "lower")).toBe("same");
    expect(verdict({ kind: "absolute", value: 0.3 }, null, 0.5)).toBe("same");
    expect(verdict({ kind: "absolute", value: 3 }, null, 0.5)).toBeNull();
  });
});

describe("signed figures", () => {
  it("uses a true minus sign and drops the sign from a zero", () => {
    expect(signedPercent(0.124)).toBe("+12%");
    expect(signedPercent(-0.08)).toBe("−8%");
    expect(signedPercent(0.001)).toBe("±0%");
    expect(signed(-2.5, (v) => `${v.toFixed(1)} °C`)).toBe("−2.5 °C");
    expect(signed(0.01, (v) => `${v.toFixed(1)} °C`)).toBe("±0.0 °C");
  });
});

describe("ordinal", () => {
  it("knows its teens", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 101, 111].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "101st",
      "111th",
    ]);
  });
});

describe("standing", () => {
  const words = { low: "shortest", high: "longest" };

  it("counts from the nearer end, this one included in the total", () => {
    expect(standing(figure({ below: 0, above: 5 }), words)).toBe("shortest of 6");
    expect(standing(figure({ below: 1, above: 4 }), words)).toBe("2nd shortest of 6");
    expect(standing(figure({ below: 4, above: 1 }), words)).toBe("2nd longest of 6");
    expect(standing(figure({ below: 5, above: 0 }), words)).toBe("longest of 6");
  });

  it("says a place far from both ends as a share of the others", () => {
    expect(standing(figure({ count: 742, below: 478, above: 263 }), words)).toBe("above 64% of the others");
    expect(standing(figure({ count: 100, below: 10, above: 90 }), words)).toBe("below 90% of the others");
  });

  it("lets ties share the better place, and says they do", () => {
    // Equal to one of the five others, and below the other four.
    expect(standing(figure({ count: 5, below: 0, above: 4 }), words)).toBe("joint shortest of 6");
    expect(standing(figure({ count: 5, below: 1, above: 3 }), words)).toBe("joint 2nd shortest of 6");
  });

  it("says nothing with too few to rank, no figure of its own, or equal to all the others", () => {
    expect(standing(figure({ count: 48, below: 0, above: 0 }), words)).toBeNull();
    expect(standing(figure({ count: 1, below: 0, above: 1 }), words)).toBeNull();
    expect(standing(figure({ value: null, below: null, above: null }), words)).toBeNull();
  });
});

describe("stripPositions", () => {
  it("places this figure and the average between the lowest and the highest", () => {
    expect(stripPositions(figure({ value: 10, average: 12.5 }))).toEqual({
      value: 0.5,
      average: 0.75,
      low: 5,
      high: 15,
    });
  });

  it("stretches the strip to a record", () => {
    expect(stripPositions(figure({ value: 25, average: 10 }))).toMatchObject({ value: 1, low: 5, high: 25 });
  });

  it("draws nothing without a spread", () => {
    expect(stripPositions(figure({ count: 1 }))).toBeNull();
    expect(stripPositions(figure({ value: 5, min: 5, max: 5 }))).toBeNull();
  });
});

describe("chartPoints", () => {
  const peers = [
    { id: 1, at: 100, figures: { km: 10 } },
    { id: 2, at: 200, figures: { km: null } },
    { id: 3, at: 300, figures: { km: 30 } },
  ];

  it("puts this event among the others by its start, and leaves out those without the figure", () => {
    expect(chartPoints("km", peers, { id: 9, at: 250, value: 20 })).toEqual([
      { id: 1, at: 100, value: 10, current: false },
      { id: 9, at: 250, value: 20, current: true },
      { id: 3, at: 300, value: 30, current: false },
    ]);
    expect(chartPoints("km", peers, { id: 9, at: 400, value: 20 }).map((p) => p.id)).toEqual([1, 3, 9]);
  });

  it("draws only the others when this event has no figure of its own", () => {
    expect(chartPoints("km", peers, { id: 9, at: 250, value: null }).map((p) => p.id)).toEqual([1, 3]);
  });
});

describe("nearestIndex", () => {
  it("picks the nearest position, and the later of two on top of each other", () => {
    expect(nearestIndex([0, 0.5, 1], 0.6)).toBe(1);
    expect(nearestIndex([0.2, 0.2, 0.9], 0.1)).toBe(1);
    expect(nearestIndex([], 0.5)).toBe(-1);
  });
});
