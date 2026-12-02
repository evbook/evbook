import L from "leaflet";
import { DEFAULT_TILE_URL, type MapTiles } from "@shared/mapTiles";

/**
 * The background layer every map draws on. One place for it, so the tile host,
 * its attribution and the options the service worker relies on cannot drift
 * apart between maps.
 */

/** Set from the session (`App.tsx`), which answers before any map is drawn. */
let source: MapTiles | undefined;

export function setTileSource(tiles: MapTiles | undefined) {
  source = tiles;
}

const OSM_ATTRIBUTION = '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>';

export function baseLayer(): L.TileLayer {
  return L.tileLayer(source?.url ?? DEFAULT_TILE_URL, {
    // An owner's attribution is text from an env var, not markup.
    attribution: source ? escapeHtml(source.attribution) : OSM_ATTRIBUTION,
    maxZoom: 19,
    // Tiles are fetched in CORS mode (OSM and the usual providers allow any
    // origin), so the service worker sees each response's status and can keep
    // it: an opaque response would have to be cached blind, and Chrome counts
    // every one of those as megabytes against the origin's quota.
    crossOrigin: true,
  });
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);
}
