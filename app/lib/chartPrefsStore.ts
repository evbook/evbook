import { browserStorage } from "./storage";

/**
 * Which series a detail page's chart draws, and against which x-axis, kept per
 * browser: a preference about how to read drives or charges, not a fact about
 * one, so it follows the reader from page to page like the remembered car. The
 * drive and charge charts each make one of these with their own series and axes.
 */
export interface ChartPrefs<S extends string, X extends string> {
  series: S[];
  xAxis: X;
}

export interface ChartPrefsStore<S extends string, X extends string> {
  /**
   * The raw string rather than storage itself, so the rules are testable without
   * a `localStorage` and because the value really is arbitrary browser text. A
   * series key this build does not know is dropped rather than fatal — it is what
   * a stored record from a newer build looks like. An empty set is kept: having
   * switched everything off is a choice, not a missing record.
   */
  fromStored(raw: string | null): ChartPrefs<S, X> | null;
  read(): ChartPrefs<S, X> | null;
  save(prefs: ChartPrefs<S, X>): void;
}

/**
 * `series` is the canonical order, which is also the axis assignment: the first
 * switched-on series takes the left axis, the second the right. Stored sets are
 * re-filtered through it so the assignment never depends on click order.
 */
export function createChartPrefsStore<S extends string, X extends string>(
  key: string,
  series: readonly S[],
  axes: readonly X[],
): ChartPrefsStore<S, X> {
  function fromStored(raw: string | null): ChartPrefs<S, X> | null {
    if (!raw) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return null;
    }
    if (typeof parsed !== "object" || parsed === null) return null;
    const record = parsed as Record<string, unknown>;
    if (!Array.isArray(record.series)) return null;
    const xAxis = axes.find((axis) => axis === record.xAxis);
    if (xAxis === undefined) return null;
    const stored: unknown[] = record.series;
    return { series: series.filter((s) => stored.includes(s)), xAxis };
  }

  return {
    fromStored,
    read() {
      try {
        return fromStored(browserStorage.getItem(key));
      } catch {
        return null;
      }
    },
    save(prefs) {
      try {
        browserStorage.setItem(key, JSON.stringify(prefs));
      } catch {
        // Storage can be denied (private mode); the preference just won't stick.
      }
    },
  };
}
