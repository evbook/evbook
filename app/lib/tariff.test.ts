import { describe, expect, it } from "bun:test";
import { weekGrid } from "@shared/tariff";
import { blankPrice, previewPrice, type WindowDraft } from "./tariff";

const window = (extra: Partial<WindowDraft>): WindowDraft => ({
  label: "",
  days: [1, 2, 3, 4, 5, 6, 7],
  start: "22:00",
  end: "06:00",
  months: [],
  rate: "0.1",
  ...extra,
});

describe("previewPrice", () => {
  it("keeps each window at its own number while an earlier one is not filled in", () => {
    const draft = {
      ...blankPrice("2026-01-01"),
      rate: "0.3",
      windows: [window({ label: "Half done", start: "" }), window({ label: "Night" })],
    };
    const price = previewPrice(draft);
    expect(price.windows).toHaveLength(2);
    // Monday 23:00 is the night window — the second one, as the draft has it.
    expect(weekGrid(price)[0]![23]).toBe(1);
    expect(weekGrid(price)[0]![12]).toBe(-1);
  });

  it("reads amounts that are not numbers yet as nothing", () => {
    const price = previewPrice({ ...blankPrice("2026-01-01"), rate: "0,3x" });
    expect(price.rate).toBe(0);
  });
});
