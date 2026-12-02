import type { PlaceStatsDto } from "@shared/api-types";
import { guessCategory } from "../../../core/geo/category";
import { carClause } from "../clauses";
import type { SqlDatabase } from "../../../platform/ports";

/**
 * The address roll-up behind the Places page. Everything is counted over drive
 * arrivals — `drives.end_address_id` — because that is what a visit is: the car
 * stopped there. Counting every geocoded address instead would make a motorway
 * passed through look like a destination.
 *
 * Not windowed. "How much of the world has this car been to" is a lifetime question,
 * and a city visited twice three years ago is still a city visited.
 */
export async function placeStats(
  db: SqlDatabase,
  carId?: number,
  options?: { topLimit?: number },
): Promise<PlaceStatsDto> {
  const topLimit = options?.topLimit ?? 10;
  const car = carClause(carId, "d");
  const arrivals = `FROM drives d JOIN addresses a ON a.id = d.end_address_id
                    WHERE d.end_date_at IS NOT NULL${car.sql}`;
  // The same arrivals, each carrying the geo-fence it landed in, if any. Matching
  // through `end_geofence_id` rather than re-testing coordinates keeps this in step
  // with the matcher: saving or deleting a geo-fence re-writes that column.
  const labelledArrivals = `FROM drives d JOIN addresses a ON a.id = d.end_address_id
                    LEFT JOIN geofences g ON g.id = d.end_geofence_id
                    WHERE d.end_date_at IS NOT NULL${car.sql}`;

  const counts = await db
    .prepare(
      `SELECT COUNT(*) AS arrivals, COUNT(DISTINCT a.id) AS addresses, COUNT(DISTINCT a.city) AS cities,
              COUNT(DISTINCT a.state) AS states, COUNT(DISTINCT a.country) AS countries
       ${arrivals}`,
    )
    .bind(...car.params)
    .first<{ arrivals: number; addresses: number; cities: number; states: number; countries: number }>();

  /** Top values of one address column by arrivals. NULLs are not a place. */
  const rankBy = (column: string) =>
    db
      .prepare(
        `SELECT ${column} AS label, COUNT(*) AS visits, MAX(d.end_date_at) AS last_at
         ${arrivals} AND ${column} IS NOT NULL AND ${column} <> ''
         GROUP BY label ORDER BY visits DESC, last_at DESC LIMIT 10`,
      )
      .bind(...car.params)
      .all<{ label: string; visits: number; last_at: number | null }>();

  const [cities, countries] = await Promise.all([rankBy("a.city"), rankBy("a.country")]);

  // Which geo-fences sit in which city, by the arrivals that matched both. Kept as
  // rows rather than GROUP_CONCAT so a comma in a geo-fence name cannot split it.
  const cityFences = await db
    .prepare(
      `SELECT DISTINCT a.city AS label, g.name AS geofence
       ${labelledArrivals} AND a.city IS NOT NULL AND a.city <> '' AND g.name IS NOT NULL`,
    )
    .bind(...car.params)
    .all<{ label: string; geofence: string }>();
  const fencesByCity = new Map<string, string[]>();
  for (const row of cityFences.results) {
    fencesByCity.set(row.label, [...(fencesByCity.get(row.label) ?? []), row.geofence]);
  }

  const addressLabel = `COALESCE(NULLIF(TRIM(COALESCE(a.road,'') || ' ' || COALESCE(a.house_number,'')), ''),
                       a.name, a.display_name, 'Unknown')`;

  const recent = await db
    .prepare(
      `SELECT ${addressLabel} AS label,
              a.name AS name, a.city AS city, a.latitude AS latitude, a.longitude AS longitude,
              COUNT(*) AS visits, MAX(d.end_date_at) AS last_at, MAX(g.name) AS geofence
       ${labelledArrivals}
       GROUP BY a.id ORDER BY last_at DESC LIMIT 20`,
    )
    .bind(...car.params)
    .all<{
      label: string;
      name: string | null;
      city: string | null;
      latitude: number | null;
      longitude: number | null;
      visits: number;
      last_at: number;
      geofence: string | null;
    }>();

  // The candidates for the next geo-fence: the places most arrived at. The raw
  // geocoder response rides along and is parsed here rather than with json_extract,
  // because imported rows may hold anything and ten rows are nothing to parse.
  const top = await db
    .prepare(
      `SELECT ${addressLabel} AS label,
              a.name AS name, a.city AS city, a.latitude AS latitude, a.longitude AS longitude, a.raw AS raw,
              COUNT(*) AS visits, MAX(d.end_date_at) AS last_at, MAX(g.name) AS geofence
       ${labelledArrivals}
       GROUP BY a.id ORDER BY visits DESC, last_at DESC LIMIT ?`,
    )
    .bind(...car.params, topLimit)
    .all<{
      label: string;
      name: string | null;
      city: string | null;
      latitude: number | null;
      longitude: number | null;
      raw: string | null;
      visits: number;
      last_at: number;
      geofence: string | null;
    }>();

  const totalArrivals = counts?.arrivals ?? 0;
  const topPlaces = top.results.map((r, index) => {
    let category = guessCategory(r.raw);
    // Home is the one guess OSM cannot make: the tags say "a residential building",
    // not whose. But a single place holding a fifth of all lifetime arrivals, ahead
    // of every other, is home in all but name. Kept conservative — rank one, an
    // established history, and no tag saying it is something else.
    if (category === null && index === 0 && r.visits >= 5 && r.visits * 5 >= totalArrivals) {
      category = "home";
    }
    return {
      label: r.label,
      name: r.name,
      city: r.city,
      visits: r.visits,
      lastAt: r.last_at,
      latitude: r.latitude,
      longitude: r.longitude,
      geofence: r.geofence,
      category,
    };
  });

  return {
    counts: {
      addresses: counts?.addresses ?? 0,
      cities: counts?.cities ?? 0,
      states: counts?.states ?? 0,
      countries: counts?.countries ?? 0,
    },
    topCities: cities.results.map((r) => ({
      label: r.label,
      visits: r.visits,
      lastAt: r.last_at,
      geofences: fencesByCity.get(r.label) ?? [],
    })),
    topCountries: countries.results.map((r) => ({ label: r.label, visits: r.visits, lastAt: r.last_at })),
    recent: recent.results.map((r) => ({
      label: r.label,
      name: r.name,
      city: r.city,
      visits: r.visits,
      lastAt: r.last_at,
      latitude: r.latitude,
      longitude: r.longitude,
      geofence: r.geofence,
    })),
    topPlaces,
  };
}
