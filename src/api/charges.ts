import { Hono } from "hono";
import type { AppEnv } from "../platform/env";
import { z } from "zod";
import { queryNumber, routeId } from "./query";
import {
  getCharge,
  getChargeSamplesForExport,
  listChargeMapPoints,
  listCharges,
  samePlace,
  samePlaceCharges,
} from "../db/queries/charges";
import { PEER_LIST_LIMIT } from "../db/queries/peers";
import { toCsv } from "./csv";
import { readGlobalSettings } from "./settings";
import { repriceCharge } from "../db/pricing";

const Filters = z.object({
  carId: queryNumber(z.number().int()).optional(),
  from: queryNumber(z.number().int()).optional(),
  to: queryNumber(z.number().int()).optional(),
  currentType: z.enum(["ac", "dc"]).optional(),
  geofenceId: queryNumber(z.number().int()).optional(),
  search: z.string().max(120).optional(),
  recorded: z.enum(["live", "reconstructed"]).optional(),
  minEnergyKwh: queryNumber(z.number()).optional(),
  maxEnergyKwh: queryNumber(z.number()).optional(),
  minDurationMin: queryNumber(z.number()).optional(),
  maxDurationMin: queryNumber(z.number()).optional(),
  minCostCents: queryNumber(z.number()).optional(),
  maxCostCents: queryNumber(z.number()).optional(),
  sort: z.enum(["date", "energy", "duration", "cost", "power", "battery"]).default("date"),
  dir: z.enum(["asc", "desc"]).default("desc"),
  limit: queryNumber(z.number().int().min(1).max(200)).default(50),
  offset: queryNumber(z.number().int().min(0)).default(0),
});

/** How many of the same place's sessions the comparison table asks for. */
const PeerList = z.object({
  limit: queryNumber(z.number().int().min(1).max(PEER_LIST_LIMIT)).default(PEER_LIST_LIMIT),
});

/** The map rolls every matching session up by place, so it neither sorts nor pages. */
const MapFilters = Filters.omit({ sort: true, dir: true, limit: true, offset: true });

/**
 * The owner's own figure for what the session cost: the total in major units,
 * fees and all, with the kWh the bill names and a note if they like. It
 * replaces whatever the tariff made of the session and no recomputation ever
 * touches it again. `value: null` clears it, and the place's tariff prices
 * the session afresh. Strict, so a stray field is an error rather than ignored
 * money.
 */
const CostPatch = z.strictObject({
  // Bounded: a figure past this is a typo, and past ~1e306 it is Infinity in cents.
  value: z.number().min(0).max(1_000_000).nullable(),
  billedKwh: z.number().min(0).max(10_000).nullable().optional(),
  note: z.string().max(500).nullable().optional(),
});

export const chargeRoutes = new Hono<{ Bindings: AppEnv }>()
  .get("/charges", async (c) => {
    const parsed = Filters.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request", message: parsed.error.message }, 400);
    const settings = await readGlobalSettings(c.env.DB);
    return c.json(await listCharges(c.env.DB, { ...parsed.data, preferredRange: settings.preferredRange }));
  })

  // Before "/charges/:id", which would otherwise take "map" for an id.
  .get("/charges/map", async (c) => {
    const parsed = MapFilters.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request", message: parsed.error.message }, 400);
    return c.json(await listChargeMapPoints(c.env.DB, parsed.data));
  })

  .get("/charges/:id", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const settings = await readGlobalSettings(c.env.DB);
    const charge = await getCharge(c.env.DB, id, settings.preferredRange);
    return charge ? c.json(charge) : c.json({ error: "not_found" }, 404);
  })

  /**
   * This session against the car's other sessions at the same place: its
   * figures beside their averages. The sessions themselves are a separate
   * request, made only when the page's table is opened.
   */
  .get("/charges/:id/same-place", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const settings = await readGlobalSettings(c.env.DB);
    const result = await samePlace(c.env.DB, id, settings.preferredRange);
    return result ? c.json(result) : c.json({ error: "not_found" }, 404);
  })

  .get("/charges/:id/same-place/charges", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const parsed = PeerList.safeParse(c.req.query());
    if (!parsed.success) return c.json({ error: "invalid_request", message: parsed.error.message }, 400);
    const settings = await readGlobalSettings(c.env.DB);
    const result = await samePlaceCharges(c.env.DB, id, settings.preferredRange, parsed.data.limit);
    return result ? c.json(result) : c.json({ error: "not_found" }, 404);
  })

  /**
   * The session's samples as CSV, every column the car reported — the charge
   * page's counterpart to the drive page's GPX download. A readable timestamp
   * leads; date_at stays beside it for anything that joins back to the tables.
   */
  .get("/charges/:id/csv", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const track = await getChargeSamplesForExport(c.env.DB, id);
    if (!track) return c.json({ error: "not_found" }, 404);

    const rows = track.samples.map((s) => ({ date: new Date(s.date_at as number).toISOString(), ...s }));
    const filename = `charge-${id}-${new Date(track.startAt).toISOString().slice(0, 10)}.csv`;
    return new Response(toCsv(rows), {
      headers: {
        "content-type": "text/csv; charset=utf-8",
        "content-disposition": `attachment; filename="${filename}"`,
      },
    });
  })

  .put("/charges/:id/cost", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    const parsed = CostPatch.safeParse(await c.req.json().catch(() => null));
    if (!parsed.success) return c.json({ error: "invalid_request", message: parsed.error.message }, 400);

    const session = await c.env.DB.prepare("SELECT id FROM charging_processes WHERE id = ?")
      .bind(id)
      .first<{ id: number }>();
    if (!session) return c.json({ error: "not_found" }, 404);

    const db = c.env.DB;
    if (parsed.data.value === null) {
      await db
        .prepare(
          "UPDATE charging_processes SET cost_cents = NULL, cost_max_cents = NULL, cost_source = NULL, " +
            "cost_detail = NULL, cost_billed_kwh = NULL, cost_note = NULL, cost_stale = 1 WHERE id = ?",
        )
        .bind(id)
        .run();
      const priced = await repriceCharge(db, id);
      return c.json({
        id,
        costCents: priced?.min ?? null,
        costMaxCents: priced && priced.max !== priced.min ? priced.max : null,
      });
    }
    const costCents = Math.round(parsed.data.value * 100);
    const note = parsed.data.note?.trim() || null;
    await db
      .prepare(
        "UPDATE charging_processes SET cost_cents = ?, cost_max_cents = NULL, cost_source = 'manual', " +
          "cost_detail = NULL, cost_billed_kwh = ?, cost_note = ?, cost_stale = 0 WHERE id = ?",
      )
      .bind(costCents, parsed.data.billedKwh ?? null, note, id)
      .run();
    return c.json({ id, costCents, costMaxCents: null });
  });
