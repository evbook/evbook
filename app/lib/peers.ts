import type { PeerFigureDto, PeerPointDto } from "@shared/api-types";

/**
 * Reading one figure of a drive or charge against the same figure of the
 * others on its route or at its place: how far from their average it is, in
 * which direction that is good news, and where it ranks among them.
 */

/** Which way is good: lower consumption, higher speed. Null for a figure with no better end. */
export type Better = "lower" | "higher" | null;

/**
 * How a difference is said. A ratio figure has a true zero, so "12% more" means
 * something; a temperature or a battery percentage does not, and 10 °C against
 * 5 °C is not "twice as warm" — that difference is said in its own units.
 */
export type Scale = "ratio" | "interval";

/** Closer than this to the average, a ratio figure is "about the same". */
const SAME_RELATIVE = 0.03;

export type Difference = { kind: "relative"; value: number } | { kind: "absolute"; value: number };

/** This figure's distance from the others' average, or null when either is missing. */
export function difference(value: number | null, average: number | null, scale: Scale): Difference | null {
  if (value == null || average == null) return null;
  if (scale === "interval") return { kind: "absolute", value: value - average };
  if (average === 0) return null;
  return { kind: "relative", value: (value - average) / Math.abs(average) };
}

/**
 * Whether the difference is good news, bad news or none. `same` is the
 * absolute difference below which an interval figure counts as level — half
 * a degree, say — since it has no percentage to measure closeness by.
 */
export function verdict(diff: Difference | null, better: Better, same = 0): "better" | "worse" | "same" | null {
  if (diff == null) return null;
  const level = diff.kind === "relative" ? SAME_RELATIVE : same;
  if (Math.abs(diff.value) < level) return "same";
  if (better == null) return null;
  return diff.value < 0 === (better === "lower") ? "better" : "worse";
}

/** A signed percentage with a true minus sign: "+12%", "−8%". */
export function signedPercent(fraction: number): string {
  const rounded = Math.round(fraction * 100);
  if (rounded === 0) return "±0%";
  return `${rounded > 0 ? "+" : "−"}${Math.abs(rounded)}%`;
}

/** A signed difference in the figure's own units, formatted by the caller: "+2.5 °C". */
export function signed(value: number, format: (magnitude: number) => string): string {
  const text = format(Math.abs(value));
  // A difference that formats as zero is shown without a sign: "+0.0 °C" reads as a fault.
  if (!/[1-9]/.test(text)) return `±${text}`;
  return `${value > 0 ? "+" : "−"}${text}`;
}

/** English ordinals: 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st. */
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? "th" : (["th", "st", "nd", "rd"][n % 10] ?? "th");
  return `${n}${suffix}`;
}

/** Past this place from either end, a rank is said as a share instead: "264th highest" means little. */
const RANKED_PLACES = 3;

/**
 * Where this figure ranks among all of them, itself included, counted from
 * whichever end it is nearer: "shortest of 12", "3rd fastest of 40". Ties
 * share the better place and say so: two equal shortest drives are both
 * "joint shortest". Further from both ends than a podium, it is the share of
 * the others on the nearer side: "above 64% of the others". Null with fewer
 * than three to rank, where the average already says it all, and when it
 * equals every one of the others, where it ranks nowhere.
 */
export function standing(figure: PeerFigureDto, words: { low: string; high: string }): string | null {
  if (figure.below == null || figure.above == null || figure.count < 2) return null;
  const ties = figure.count - figure.below - figure.above;
  if (ties === figure.count) return null;
  const total = figure.count + 1;
  const fromLow = figure.below + 1;
  const fromHigh = figure.above + 1;
  const nearLow = fromLow <= fromHigh;
  const [place, word] = nearLow ? [fromLow, words.low] : [fromHigh, words.high];
  if (place > RANKED_PLACES) {
    // The others it beats on its far side: below most of them when it sits near the low end.
    const share = Math.round(((nearLow ? figure.above : figure.below) / figure.count) * 100);
    return `${nearLow ? "below" : "above"} ${share}% of the others`;
  }
  return `${ties > 0 ? "joint " : ""}${place === 1 ? "" : `${ordinal(place)} `}${word} of ${total}`;
}

/**
 * Where on a strip from the lowest to the highest figure this one and the
 * average fall, as fractions from 0 to 1. The strip spans this figure too, so
 * a record is drawn at the end rather than off it. Null when there is no
 * spread to draw — fewer than two others, or all of them equal to it.
 */
export function stripPositions(
  figure: PeerFigureDto,
): { value: number | null; average: number | null; low: number; high: number } | null {
  if (figure.min == null || figure.max == null || figure.count < 2) return null;
  const low = Math.min(figure.min, figure.value ?? figure.min);
  const high = Math.max(figure.max, figure.value ?? figure.max);
  if (high === low) return null;
  const at = (v: number | null) => (v == null ? null : (v - low) / (high - low));
  return { value: at(figure.value), average: at(figure.average), low, high };
}

/** One event's figure as a chart draws it. */
export interface ChartPoint {
  id: number;
  at: number;
  value: number;
  /** The event the page is about, rather than one of the others. */
  current: boolean;
}

/**
 * One figure of every event that has it, oldest first, with this event among
 * the others where its start puts it — it is the newest on the day it was
 * driven and somewhere in the middle when the page is opened a year later.
 */
export function chartPoints<K extends string>(
  key: K,
  peers: PeerPointDto<K>[],
  current: { id: number; at: number | null; value: number | null },
): ChartPoint[] {
  const points: ChartPoint[] = [];
  for (const peer of peers) {
    const value = peer.figures[key];
    if (value != null) points.push({ id: peer.id, at: peer.at, value, current: false });
  }
  if (current.value != null && current.at != null) {
    const at = current.at;
    const after = points.findIndex((point) => point.at > at);
    points.splice(after === -1 ? points.length : after, 0, { id: current.id, at, value: current.value, current: true });
  }
  return points;
}

/**
 * Which of the positions is nearest to `at`: the dot a pointer over a chart
 * means. Of several equally near — dots on top of each other — the last, which
 * is the most recent event. -1 when there are none.
 */
export function nearestIndex(positions: number[], at: number): number {
  let nearest = -1;
  let distance = Infinity;
  positions.forEach((position, index) => {
    const d = Math.abs(position - at);
    if (d <= distance) {
      nearest = index;
      distance = d;
    }
  });
  return nearest;
}
