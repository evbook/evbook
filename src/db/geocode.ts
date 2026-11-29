import {
  POI_RADIUS_M,
  ownPoiCategory,
  poiLookup,
  reverseLookup,
  type AddressAttrs,
  type PoiResult,
} from "../core/geo/nominatim";
import type { SqlDatabase } from "../platform/ports";

/**
 * Reverse geocoding for the write layer: from a point to a row in `addresses`.
 * `Repo.resolveAddress` is the entry point the logger, the import and the repair
 * sweeps call, and the import overrides around it.
 */

export interface GeocodeContext {
  /** Fixture geocoder for local runs; empty or omitted means real Nominatim. */
  baseUrl?: string;
  /** Called immediately before every outbound request — see `Repo.beforeGeocodeRequest`. */
  beforeRequest: () => Promise<void>;
  /** Told whether the POI layer answered, or was skipped because it could not (a 429). */
  poiAnswered?: (answered: boolean) => void;
}

/**
 * Reverse-geocode a point and return the address row id, reusing an existing
 * row when OSM reports the same place. Returns null if geocoding fails.
 */
export async function geocodeAddress(
  db: SqlDatabase,
  latitude: number | null,
  longitude: number | null,
  context: GeocodeContext,
): Promise<number | null> {
  if (latitude == null || longitude == null) return null;

  const language = await geocodeLanguage(db);
  await context.beforeRequest();
  const address = await reverseLookup(latitude, longitude, language, context.baseUrl);
  if (!address) return null;

  // Sometimes the first answer already is the POI: a coordinate inside a
  // footprint gets the thing itself, name, road and classification in one
  // response. Taking it as one means no second request — and no radius test,
  // which the POI layer's answer for something airport-sized can only fail.
  const own = ownPoiCategory(address);
  if (own) {
    context.poiAnswered?.(true);
    return storeAddress(db, address, own, true);
  }

  // What is *there* beats the road it opens onto. A stop is remembered by the
  // petrol station or the supermarket, not by a street that in this case does
  // not even have a name — see POI_RADIUS_M for why the reach is bounded, and
  // why it is shorter when a real street address is the thing being displaced.
  const found = await resolvePoi(latitude, longitude, address, language, context);
  const poi = found.asked ? found.poi : null;
  context.poiAnswered?.(found.asked);
  return storeAddress(db, poi ?? address, poi?.poi_category ?? null, found.asked);
}

/**
 * The named thing at a point, if one is near enough to be where the car was.
 *
 * Skipped when the primary answer is already a POI — Nominatim returns one
 * directly whenever the coordinate falls inside its footprint, and asking again
 * would be a second request for an answer already in hand.
 */
async function resolvePoi(
  latitude: number,
  longitude: number,
  address: AddressAttrs,
  language: string,
  context: GeocodeContext,
): Promise<PoiResult> {
  // Already a POI as far as the address layer is concerned; nothing to add.
  if (address.name && !address.road) return { asked: true, poi: null };
  const hasStreet = address.road != null;
  await context.beforeRequest();
  return poiLookup(latitude, longitude, hasStreet ? POI_RADIUS_M.tight : POI_RADIUS_M.loose, language, context.baseUrl);
}

const ADDRESS_COLUMNS: (keyof AddressAttrs)[] = [
  "osm_id",
  "osm_type",
  "display_name",
  "name",
  "house_number",
  "road",
  "neighbourhood",
  "city",
  "county",
  "postcode",
  "state",
  "state_district",
  "country",
  "latitude",
  "longitude",
  "raw",
];

/**
 * Insert or reuse the row for one OSM object, and return its id.
 *
 * `poiAsked` records whether the POI layer actually answered. A row written
 * while the geocoder was rate-limiting is left unmarked so the sweep can come
 * back to it, rather than being retired on the strength of a 429.
 */
async function storeAddress(
  db: SqlDatabase,
  address: AddressAttrs,
  poiCategory: string | null,
  poiAsked: boolean,
): Promise<number | null> {
  const existing = await db
    .prepare("SELECT id FROM addresses WHERE osm_id = ? AND osm_type = ?")
    .bind(address.osm_id, address.osm_type)
    .first<{ id: number }>();
  if (existing) {
    // A row first seen through the address layer and met again as a POI learns
    // what it is; the reverse never happens, so this only ever adds.
    if (poiCategory) {
      await db
        .prepare("UPDATE addresses SET poi_category = COALESCE(poi_category, ?) WHERE id = ?")
        .bind(poiCategory, existing.id)
        .run();
    }
    return existing.id;
  }

  const now = Date.now();
  const inserted = await db
    .prepare(
      `INSERT INTO addresses (${ADDRESS_COLUMNS.join(", ")}, poi_category, poi_checked_at, inserted_at, updated_at) ` +
        `VALUES (${ADDRESS_COLUMNS.map(() => "?").join(", ")}, ?, ?, ?, ?) ` +
        "ON CONFLICT(osm_id, osm_type) DO UPDATE SET updated_at = excluded.updated_at RETURNING id",
    )
    .bind(...ADDRESS_COLUMNS.map((c) => address[c] ?? null), poiCategory, poiAsked ? now : null, now, now)
    .first<{ id: number }>();
  return inserted?.id ?? null;
}

async function geocodeLanguage(db: SqlDatabase): Promise<string> {
  const row = await db
    .prepare("SELECT geocode_language FROM settings WHERE id = 1")
    .first<{ geocode_language: string }>();
  return row?.geocode_language ?? "en";
}
