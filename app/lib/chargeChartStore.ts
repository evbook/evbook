import { createChartPrefsStore, type ChartPrefs } from "./chartPrefsStore";

/**
 * Which telemetry series the charge chart draws, and against which x-axis — the
 * charge page's sibling of `driveChartStore`.
 *
 * In canonical order, which is also the axis assignment (see
 * `createChartPrefsStore`). `packTemp` is one chip for two lines — coldest and
 * warmest module — because the gap between them is the thing being read, and it
 * only exists on one scale.
 */
export const CHARGE_CHART_SERIES = ["power", "battery", "energy", "range", "voltage", "current", "packTemp"] as const;
export type ChargeChartSeriesKey = (typeof CHARGE_CHART_SERIES)[number];

/** Clock time, or state of charge — the axis the DC taper is read against. */
export type ChargeChartPrefs = ChartPrefs<ChargeChartSeriesKey, "time" | "soc">;

/** The pair the old fixed chart led with — what went in, and how full it got. */
export const DEFAULT_CHARGE_CHART: ChargeChartPrefs = { series: ["power", "battery"], xAxis: "time" };

const store = createChartPrefsStore("evbook.chargeChart", CHARGE_CHART_SERIES, ["time", "soc"]);

export const chargeChartFromStored = store.fromStored;
export const readChargeChart = store.read;
export const saveChargeChart = store.save;
