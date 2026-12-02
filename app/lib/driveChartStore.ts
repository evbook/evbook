import { createChartPrefsStore, type ChartPrefs } from "./chartPrefsStore";

/**
 * Which telemetry series the drive chart draws, and against which x-axis.
 *
 * In canonical order, which is also the axis assignment (see `createChartPrefsStore`).
 */
export const DRIVE_CHART_SERIES = ["speed", "power", "battery", "range", "elevation", "outside", "inside"] as const;
export type DriveChartSeriesKey = (typeof DRIVE_CHART_SERIES)[number];

export type DriveChartPrefs = ChartPrefs<DriveChartSeriesKey, "time" | "distance">;

/** The pair the old fixed chart led with — how fast, and what it cost. */
export const DEFAULT_DRIVE_CHART: DriveChartPrefs = { series: ["speed", "power"], xAxis: "time" };

const store = createChartPrefsStore("evbook.driveChart", DRIVE_CHART_SERIES, ["time", "distance"]);

export const driveChartFromStored = store.fromStored;
export const readDriveChart = store.read;
export const saveDriveChart = store.save;
