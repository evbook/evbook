import { describe, expect, it } from "bun:test";
import { initialDraft, reconcileDraft, type DraftState } from "./useDebouncedInput";

/**
 * A debounced search box shows what is typed at once and hands it to the URL
 * later, so the URL's value arrives a beat behind. These cover telling that
 * echo of our own commit apart from someone else's edit — a chip cleared, Clear
 * all — which has to win over whatever is half-typed.
 */

const same = (a: string, b: string) => a === b;
const typed = (state: DraftState<string>, value: string): DraftState<string> => ({ ...state, draft: { value } });
const committed = (state: DraftState<string>, value: string): DraftState<string> => ({
  ...state,
  committed: { value },
});

describe("reconciling a draft with its owner's value", () => {
  it("leaves the state alone while the owner's value holds", () => {
    const state = typed(initialDraft(""), "Lei");
    expect(reconcileDraft(state, "", same)).toBe(state);
  });

  it("lets go of the draft once our own commit lands", () => {
    const state = committed(typed(initialDraft(""), "Leipzig"), "Leipzig");
    const next = reconcileDraft(state, "Leipzig", same);
    expect(next.draft).toBeNull();
    expect(next.epoch).toBe(0);
  });

  it("keeps what was typed after a commit that is only now landing", () => {
    // "Lei" committed, "Leip" typed before the URL caught up with "Lei".
    const state = typed(committed(typed(initialDraft(""), "Lei"), "Lei"), "Leip");
    const next = reconcileDraft(state, "Lei", same);
    expect(next.draft).toEqual({ value: "Leip" });
    expect(next.epoch).toBe(0);
  });

  it("gives way to a change made somewhere else, and drops what was pending", () => {
    const state = committed(typed(initialDraft(""), "Leipzig"), "Leipzig");
    const landed = reconcileDraft(state, "Leipzig", same);
    const cleared = reconcileDraft(typed(landed, "Leipzig Nord"), "", same);
    expect(cleared.draft).toBeNull();
    expect(cleared.seen).toBe("");
    expect(cleared.epoch).toBe(1);
  });

  it("compares with the given equality, not identity", () => {
    type Range = { min: string; max: string };
    const sameRange = (a: Range, b: Range) => a.min === b.min && a.max === b.max;
    const state = initialDraft<Range>({ min: "", max: "" });
    expect(reconcileDraft(state, { min: "", max: "" }, sameRange)).toBe(state);
  });
});
