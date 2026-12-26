#!/usr/bin/env bun
// Generates shared/cameras-cy.json, the Cyprus fixed-camera dataset.
//
// Sources:
// - Cyprus National Access Point, Traffic Enforcement Cameras (DATEX II):
//   https://fixcyprus.cy/gnosis/open/api/nap/datasets/traffic_enforcement_cameras/
//   Licence: CC BY 4.0 (Ministry of Transport, Communications and Works).
// - OpenStreetMap highway=speed_camera nodes for Cyprus (maxspeed only),
//   via speedcams.world CSV export. Licence: ODbL 1.0, (c) OpenStreetMap contributors.
//
// Re-run to refresh: bun scripts/generate-cameras-cy.mjs
// Review the JSON diff before committing. The limit is copied from the
// nearest OSM camera node within 75 m, else null. fineFromKmh is the
// lowest fined speed under the Cyprus police tolerance (urban limits
// 10% + 2 km/h, interurban 20%), baked at generation time so runtime
// code stays country-agnostic.

import { writeFileSync } from "node:fs";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const DATEX_URL = "https://fixcyprus.cy/gnosis/open/api/nap/datasets/traffic_enforcement_cameras/";
const OSM_CSV_URL = "https://speedcams.world/downloads/cy/cy-all.csv";

const LIMIT_MATCH_RADIUS_M = 75;

function fineFromKmh(limitKmh) {
  if (limitKmh === null) return null;
  const threshold = limitKmh <= 65 ? limitKmh * 1.1 + 2 : limitKmh * 1.2;
  return Math.round(threshold * 10) / 10;
}

function haversineMeters(latA, lonA, latB, lonB) {
  const r = Math.PI / 180;
  const dLat = (latB - latA) * r;
  const dLon = (lonB - lonA) * r;
  const a = Math.sin(dLat / 2) ** 2 + Math.cos(latA * r) * Math.cos(latB * r) * Math.sin(dLon / 2) ** 2;
  return 2 * 6_371_008.8 * Math.asin(Math.sqrt(a));
}

function decodeEntities(s) {
  return s
    .replaceAll("&amp;", "&")
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">");
}

function firstEnValue(block, tag) {
  const re = new RegExp(`<${tag}>\\s*<common:value>([^<]+)</common:value>\\s*<common:lang>en</common:lang>`);
  const v = block.match(re)?.[1]?.trim();
  return v ? decodeEntities(v) : null;
}

function firstTag(block, tag) {
  return block.match(new RegExp(`<${tag}>([^<]+)</${tag}>`))?.[1]?.trim() ?? null;
}

async function fetchText(url) {
  const res = await fetch(url, { headers: { "user-agent": "evbook/1.0" } });
  if (!res.ok) throw new Error(`GET ${url} -> ${res.status}`);
  return res.text();
}

const xml = await fetchText(DATEX_URL);
const blocks = xml.split(/<trafficEquipment>/).slice(1);
const cameras = [];
const seenIds = new Set();
for (const block of blocks) {
  const id = firstTag(block, "common:identifier");
  if (!id || seenIds.has(id)) continue; // official feed has rare duplicate ids
  seenIds.add(id);
  const name = firstEnValue(block, "equipmentName");
  const city = firstEnValue(block, "common:addressLineText");
  const lat = Number(firstTag(block, "common:latitude"));
  const lon = Number(firstTag(block, "common:longitude"));
  if (!name || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  cameras.push({ id, name, city: city ?? "", latitude: lat, longitude: lon });
}

const csv = await fetchText(OSM_CSV_URL);
const osmCameras = [];
const csvLines = csv.split("\n").filter((l) => l && !l.startsWith("#"));
const csvHeader = (csvLines[0] ?? "").split(",").map((h) => h.trim());
const iLat = csvHeader.indexOf("latitude");
const iLon = csvHeader.indexOf("longitude");
const iMax = csvHeader.indexOf("maxspeed");
if (iLat < 0 || iLon < 0 || iMax < 0) throw new Error("unexpected CSV header");
for (const line of csvLines.slice(1)) {
  const cols = line.split(",");
  const osmId = cols[0];
  const latS = cols[iLat];
  const lonS = cols[iLon];
  const maxspeed = cols[iMax];
  const lat = Number(latS);
  const lon = Number(lonS);
  if (!osmId || !Number.isFinite(lat) || !Number.isFinite(lon)) continue;
  const limit = maxspeed ? Number(maxspeed) : null;
  osmCameras.push({
    lat,
    lon,
    limitKmh: limit !== null && Number.isFinite(limit) ? limit : null,
  });
}

const out = cameras
  .map((c) => {
    let best = null;
    let bestDist = Infinity;
    for (const o of osmCameras) {
      const d = haversineMeters(c.latitude, c.longitude, o.lat, o.lon);
      if (d < bestDist) {
        bestDist = d;
        best = o;
      }
    }
    const limitKmh = best !== null && bestDist <= LIMIT_MATCH_RADIUS_M ? best.limitKmh : null;
    return {
      id: c.id,
      name: c.name,
      city: c.city,
      lat: c.latitude,
      lon: c.longitude,
      limitKmh,
      fineFromKmh: fineFromKmh(limitKmh),
    };
  })
  .sort((a, b) => a.lat - b.lat || a.lon - b.lon || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

const path = resolve(root, "shared/cameras-cy.json");
writeFileSync(path, `${JSON.stringify(out, null, 2)}\n`);
console.log(
  `wrote ${out.length} cameras (${out.filter((c) => c.limitKmh === null).length} without limit) to shared/cameras-cy.json`,
);
