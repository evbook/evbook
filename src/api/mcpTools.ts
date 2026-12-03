import { z } from "zod";

/**
 * The MCP server's tools (docs/mcp.md). Each one is a read of an existing
 * `/api/v1` route, made in-process by src/api/mcp.ts: the filters, units, demo
 * handling and DTOs are the API's own (docs/api.md), so a tool can never
 * disagree with the page that shows the same data. No tool writes anything,
 * and every answer passes through `scrub` below on the way out.
 */

/** A date the model can write: `2026-11-01`, or a full ISO date-time. Becomes epoch milliseconds. */
const when = z
  .string()
  .refine((value) => !Number.isNaN(Date.parse(value)), "an ISO 8601 date, like 2026-11-01")
  .describe("ISO 8601 date or date-time; a bare date is midnight UTC");

const carId = z.number().int().positive().describe("A car's id, from list_cars");
const limit = z.number().int().min(1).max(50).default(20).describe("Rows per page, at most 50");
const offset = z.number().int().min(0).default(0).describe("Rows to skip, for the next page");
const dir = z.enum(["asc", "desc"]).default("desc");

const window = {
  carId: carId.optional().describe("One car's; every car's when left out"),
  from: when.optional().describe("Start of the window (ISO 8601)"),
  to: when.optional().describe("End of the window (ISO 8601)"),
};

export interface ToolDefinition<S extends z.ZodObject = z.ZodObject> {
  name: string;
  title: string;
  description: string;
  input: S;
  /** The API path and query to read, from the validated input. */
  request(input: z.output<S>): { path: string; query?: Record<string, string | number | undefined> };
}

const ms = (iso: string | undefined) => (iso === undefined ? undefined : Date.parse(iso));
const windowQuery = (input: { carId?: number; from?: string; to?: string }) => ({
  carId: input.carId,
  from: ms(input.from),
  to: ms(input.to),
});

function tool<S extends z.ZodObject>(definition: ToolDefinition<S>): ToolDefinition {
  return definition as unknown as ToolDefinition;
}

export const TOOLS: readonly ToolDefinition[] = [
  tool({
    name: "get_preferences",
    title: "Owner's preferences",
    description:
      "The owner's currency, time zone and preferred units. Call it first: every other tool answers in metric units " +
      "(km, kWh, °C, bar), times in UTC and money in cents of this currency.",
    input: z.object({}),
    request: () => ({ path: "/settings" }),
  }),
  tool({
    name: "list_cars",
    title: "Cars",
    description: "Every car in the logbook: id, name, model, make, and whether EVBook is logging it.",
    input: z.object({}),
    request: () => ({ path: "/cars" }),
  }),
  tool({
    name: "get_car_status",
    title: "Car status now",
    description:
      "One car's current state: asleep, online, driving or charging, and since when; battery level and range; charging " +
      "power; whether it is locked, doors and windows, climate, tyre pressures and software updates. No location. " +
      "Asks the car's logger, so use it only when the current state matters.",
    input: z.object({ carId }),
    request: ({ carId }) => ({ path: `/cars/${carId}/summary` }),
  }),
  tool({
    name: "list_drives",
    title: "Drives",
    description:
      "Drives, newest first by default, with distance, duration, energy, consumption, battery levels and start and end " +
      "places, plus totals over every drive that matches. Filter by car, time window, place name or distance.",
    input: z.object({
      ...window,
      search: z.string().max(120).optional().describe("Part of a start or end place's name or address"),
      minDistanceKm: z.number().min(0).optional(),
      maxDistanceKm: z.number().min(0).optional(),
      sort: z.enum(["date", "distance", "duration", "speed", "consumption", "energy", "battery"]).default("date"),
      dir,
      limit,
      offset,
    }),
    request: (input) => ({
      path: "/drives",
      query: {
        ...windowQuery(input),
        search: input.search,
        minDistanceKm: input.minDistanceKm,
        maxDistanceKm: input.maxDistanceKm,
        sort: input.sort,
        dir: input.dir,
        limit: input.limit,
        offset: input.offset,
      },
    }),
  }),
  tool({
    name: "get_drive",
    title: "One drive",
    description:
      "One drive in detail: distance, duration, speeds, power, temperatures, energy and start and end places. " +
      "No GPS track or coordinates.",
    input: z.object({ driveId: z.number().int().positive().describe("From list_drives") }),
    request: ({ driveId }) => ({ path: `/drives/${driveId}` }),
  }),
  tool({
    name: "list_charges",
    title: "Charging sessions",
    description:
      "Charging sessions, newest first by default, with energy added, duration, cost, power, battery levels and place, " +
      "plus totals over every session that matches. Filter by car, time window, AC or DC, or place name.",
    input: z.object({
      ...window,
      currentType: z.enum(["ac", "dc"]).optional().describe("dc: fast chargers only; ac: everything else"),
      search: z.string().max(120).optional().describe("Part of the place's name or address"),
      sort: z.enum(["date", "energy", "duration", "cost", "power", "battery"]).default("date"),
      dir,
      limit,
      offset,
    }),
    request: (input) => ({
      path: "/charges",
      query: {
        ...windowQuery(input),
        currentType: input.currentType,
        search: input.search,
        sort: input.sort,
        dir: input.dir,
        limit: input.limit,
        offset: input.offset,
      },
    }),
  }),
  tool({
    name: "get_charge",
    title: "One charging session",
    description: "One charging session in detail: energy, cost, power and battery level over the session.",
    input: z.object({ chargeId: z.number().int().positive().describe("From list_charges") }),
    request: ({ chargeId }) => ({ path: `/charges/${chargeId}` }),
  }),
  tool({
    name: "get_period_stats",
    title: "Totals by period",
    description:
      "Distance, energy, charging and cost rolled up per day, week, month or year over a window (by default the " +
      "periods up to now).",
    input: z.object({ period: z.enum(["day", "week", "month", "year"]).default("month"), ...window }),
    request: (input) => ({ path: "/stats", query: { period: input.period, ...windowQuery(input) } }),
  }),
  tool({
    name: "get_charging_stats",
    title: "Charging statistics",
    description: "Charging over a window: energy and cost by AC and DC, by place, and the charging power reached.",
    input: z.object(window),
    request: (input) => ({ path: "/stats/charging", query: windowQuery(input) }),
  }),
  tool({
    name: "get_driving_stats",
    title: "Driving statistics",
    description:
      "Driving over a window: drive count, distance, median drive length, top speed, daily and projected annual " +
      "mileage, speed distribution and top destinations.",
    input: z.object(window),
    request: (input) => ({ path: "/stats/drives", query: windowQuery(input) }),
  }),
  tool({
    name: "get_efficiency_stats",
    title: "Efficiency",
    description:
      "Net and gross consumption, charging loss share, and how consumption depends on outside temperature, over a window.",
    input: z.object(window),
    request: (input) => ({ path: "/stats/efficiency", query: windowQuery(input) }),
  }),
  tool({
    name: "list_trips",
    title: "Trips",
    description:
      "One car's drives grouped into journeys away from home, with their stops and charging along the way. " +
      "The window defaults to the last 90 days; a year of trips is a long answer.",
    input: z.object({ carId, from: window.from, to: window.to }),
    request: (input) => ({
      path: "/trips",
      query: { ...windowQuery(input), from: ms(input.from) ?? Date.now() - 90 * 86_400_000 },
    }),
  }),
  tool({
    name: "list_places",
    title: "Places",
    description: "The places the owner named (home, work, chargers) with their charging tariffs. No coordinates.",
    input: z.object({}),
    request: () => ({ path: "/geofences" }),
  }),
  tool({
    name: "get_place_stats",
    title: "Where the car goes",
    description:
      "Lifetime place summary (all history, not filtered by date): counts of addresses, cities, states and countries " +
      "visited, plus recent and most-visited places by drive arrivals. No coordinates.",
    input: z.object({
      carId: window.carId,
      limit: z.number().int().min(1).max(50).optional().describe("Most-visited places to return, at most 50"),
    }),
    request: (input) => ({ path: "/stats/places", query: { carId: input.carId, limit: input.limit } }),
  }),
];

/**
 * Keys whose values never leave through MCP, at any depth: coordinates and
 * tracks (where the owner lives and goes is the most sensitive thing EVBook
 * holds, and a place name answers the question), and the VIN. Any key whose
 * name contains `latitude` or `longitude` (such as `startLatitude` /
 * `endLongitude` on a drive) is also dropped below.
 */
const DROPPED_KEYS = new Set([
  "latitude",
  "longitude",
  "lat",
  "lng",
  "lon",
  "heading",
  "positions",
  "path",
  "track",
  "tracks",
  "polyline",
  "vin",
]);

const COORD_KEY = /latitude|longitude/i;

/** Timestamps whose names do not end in `At`: a window's edges, a state's start, or a TimeSpan's bounds. */
const TIME_KEYS = new Set(["since", "from", "to", "after", "before"]);

/** Epoch milliseconds between 2000 and 2100: what an `…At` field holds. */
const isEpochMs = (value: unknown): value is number =>
  typeof value === "number" && value > 946_684_800_000 && value < 4_102_444_800_000;

/**
 * An API answer made fit for a model: the dropped keys gone, arrays of raw
 * samples gone (`samples` — a session's minute-by-minute readings, hundreds of
 * rows a model has no use for), and timestamps (`startAt`, `since`, …)
 * written as ISO 8601 rather than epoch milliseconds.
 */
export function scrub(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(scrub);
  if (typeof value !== "object" || value === null) return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value)) {
    if (DROPPED_KEYS.has(key) || COORD_KEY.test(key)) continue;
    if (key === "samples" && Array.isArray(inner)) continue;
    const isTime = key.endsWith("At") || TIME_KEYS.has(key);
    out[key] = isTime && isEpochMs(inner) ? new Date(inner).toISOString() : scrub(inner);
  }
  return out;
}
