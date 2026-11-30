/**
 * Where the maps' background tiles come from.
 *
 * The default is OpenStreetMap's own tile server, on its bare host: OSM asks
 * for that one, and the a/b/c subdomains the maps used to spread over gave the
 * browser three cache entries for the same tile. An owner whose instance OSM
 * throttles, or who would rather use a provider they have a key for, sets
 * `MAP_TILE_URL` (and `MAP_TILE_ATTRIBUTION`, which that provider's terms
 * will ask for).
 */
export interface MapTiles {
  /** A Leaflet URL template with `{z}`, `{x}` and `{y}`; `{r}` asks for retina tiles where the provider has them. */
  url: string;
  /** Plain text, shown in the map's corner. */
  attribution: string;
}

export const DEFAULT_TILE_URL = "https://tile.openstreetmap.org/{z}/{x}/{y}.png";

/**
 * `MAP_TILE_URL` and `MAP_TILE_ATTRIBUTION` as the SPA should use them, or
 * undefined for the default. A URL that is not an https template with `{z}`,
 * `{x}` and `{y}` is ignored rather than leaving every map blank: the reason is
 * returned for the server log.
 */
export function mapTilesFrom(url: string, attribution: string): { tiles?: MapTiles; problem?: string } {
  const template = url.trim();
  if (!template) return {};
  const missing = ["{z}", "{x}", "{y}"].filter((part) => !template.includes(part));
  if (missing.length) return { problem: `MAP_TILE_URL has no ${missing.join(", ")}; using OpenStreetMap` };
  let parsed: URL;
  try {
    // `{s}.` dropped so a subdomain template is credited to its domain.
    parsed = new URL(template.replace("{s}.", "").replace(/\{[a-z]+\}/g, "0"));
  } catch {
    return { problem: "MAP_TILE_URL is not a URL; using OpenStreetMap" };
  }
  if (parsed.protocol !== "https:") return { problem: "MAP_TILE_URL must be https; using OpenStreetMap" };
  return { tiles: { url: template, attribution: attribution.trim() || parsed.hostname } };
}
