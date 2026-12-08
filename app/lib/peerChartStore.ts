import { browserStorage } from "./storage";

/**
 * How the comparison under a drive or a charge draws each figure: every event
 * as a dot along the figure's range, or the figure's course from the oldest
 * event to the newest. Kept per browser, like the detail charts' setup: it is
 * a way of reading comparisons, not a fact about one drive, so one choice
 * holds for the route card and the place card alike.
 */
export const PEER_CHARTS = ["spread", "time"] as const;
export type PeerChartKind = (typeof PEER_CHARTS)[number];

export const DEFAULT_PEER_CHART: PeerChartKind = "spread";

const KEY = "evbook.peerChart";

/**
 * The raw string rather than storage itself, so the rule is testable without a
 * `localStorage`. Anything this build does not know reads as nothing stored.
 */
export function peerChartFromStored(raw: string | null): PeerChartKind | null {
  return PEER_CHARTS.find((kind) => kind === raw) ?? null;
}

export function readPeerChart(): PeerChartKind | null {
  try {
    return peerChartFromStored(browserStorage.getItem(KEY));
  } catch {
    return null;
  }
}

export function savePeerChart(kind: PeerChartKind): void {
  try {
    browserStorage.setItem(KEY, kind);
  } catch {
    // Storage can be denied (private mode); the preference just won't stick.
  }
}
