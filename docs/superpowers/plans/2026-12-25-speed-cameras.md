# Speed Cameras (Cyprus) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** On a drive detail page, show fixed-camera passes in Cyprus with interpolated speed vs the camera's limit, marking theoretical exceedances.

**Architecture:** A committed static dataset (`shared/cameras-cy.json`, generated once from the official CyNAP DATEX II feed + OSM limits) feeds a pure function in `shared/cameras.ts` that projects each camera onto the drive's route segments and interpolates speed/time. `getDrive` computes passes on read from full-resolution positions (one extra lightweight SELECT) and attaches them to `DriveDetailDto`; `DriveDetail` renders markers on the existing `RouteMap` and a list under the map. No migration, no new dependency, no stored events.

**Tech Stack:** TypeScript, Bun (`bun test` for pure `shared/` specs), Leaflet via existing `RouteMap`, existing units helpers (`u.speed`).

**Spec:** `docs/superpowers/specs/2026-12-25-speed-cameras-design.md`

## Global Constraints

- Pass radius: camera within **75 m** of a route segment (projected point).
- Dedupe: passes whose projected points are within **100 m** collapse to one (closest camera wins).
- Exceeded is raw `speedKmh > limitKmh`; no tolerance buffer in v1. `limitKmh: null` → never exceeded.
- Direction of the camera is ignored in v1 (known false-pass risk, documented in spec).
- No database migration, no stored camera events, no new runtime dependency (no XML parser package; generator uses regex over the stable feed).
- DTO speeds are canonical km/h; conversion to mi/h happens only in the UI via the existing `u.speed(kmh, units)` helper (`app/lib/units.ts:45`).
- Dataset attribution (CC-BY-4.0 CyNAP, ODbL OpenStreetMap) in the generator script header and as a source line in the UI section.
- UI strings are hardcoded English, matching the rest of `DriveDetail.tsx` (no i18n mechanism exists).
- Deviations from spec forced by codebase facts: full-resolution positions are *not* materialised by `getDrive` today (downsampling happens in SQL, `src/db/queries/drives.ts:541-568`), so Task 3 adds one SELECT of the four needed columns; the pure function takes a minimal `CameraPoint` type instead of `DrivePointDto` (which is not exported).

## Review Focus

- Camera on the opposite carriageway, within 75 m, with the car over that camera's limit → v1 reports a theoretical exceedance. Accepted; mitigated only by UI wording (facts, no "violation"/fine language).
- Tesla samples with `speedKmh: null` (schema allows it) → segments touching a null-speed endpoint cannot be interpolated and must be skipped, not crash and not fabricate a speed. Pinned in Task 2 tests.
- Reconstructed drives / drives with zero stored positions → `cameraPasses` is `[]` and the UI section renders nothing. Pinned in Task 2 (`cameraPasses([], cameras)` → `[]`) and Task 4 (conditional render).
- Long drives: the Task 3 query returns every position row (thousands for a multi-hour drive). Acceptable on a detail endpoint; do not reuse the 500-point downsampled list (segments too long, interpolation meaningless).
- Duplicate device ids or duplicate coordinates in the official DATEX II source → generator dedupes by id (keep first); dataset sanity test asserts unique ids so a dirty refresh fails loudly instead of silently shipping.

---

### Task 1: Cyprus camera dataset generation

**Files:**
- Create: `scripts/generate-cameras-cy.mjs`
- Create: `shared/cameras-cy.json` (generated, committed)

**Interfaces:**
- Consumes: DATEX II XML at `https://fixcyprus.cy/gnosis/open/api/nap/datasets/traffic_enforcement_cameras/`; OSM-derived CSV at `https://speedcams.world/downloads/cy/cy-all.csv` (columns `id,latitude,longitude,type,maxspeed,unit,country_code,region`).
- Produces: `shared/cameras-cy.json` — array of `{ id: string, name: string, city: string, lat: number, lon: number, limitKmh: number | null }`, sorted by `(lat, lon, id)`. Consumed by Tasks 2–3.

- [ ] **Step 1: Write the generator**

`scripts/generate-cameras-cy.mjs`, modelled on `scripts/generate-migrations.mjs` (`#!/usr/bin/env bun`, `node:fs`/`node:path`, repo root via `resolve(import.meta.dirname, "..")`). Header comment carries attribution: "Sources: Cyprus National Access Point traffic enforcement cameras (CC BY 4.0); OpenStreetMap speed-camera nodes via speedcams.world (ODbL). Re-run to refresh; review the JSON diff before committing."

Logic: fetch XML text; split on `<trafficEquipment>` blocks; per block extract with regex — first `<common:identifier>([^<]+)</common:identifier>` → `id` (dedupe by id, keep first), first EN `<equipmentName>` value → `name`, first EN `<common:addressLineText>` value → `city`, `<common:latitude>` / `<common:longitude>` → numbers. Fetch CSV text; skip `#` comment lines and header; parse rows, keep numeric `maxspeed` or `null`. For each camera find the nearest CSV row by haversine (inline, Earth radius 6_371_008.8); if within 75 m set `limitKmh` to its maxspeed else `null`. Write JSON with 2-space indent + trailing newline.

- [ ] **Step 2: Run it and verify the output**

Run: `bun scripts/generate-cameras-cy.mjs`
Then: `bun -e 'const d=await Bun.file("shared/cameras-cy.json").json(); console.log(d.length, new Set(d.map(c=>c.id)).size); for (const c of d) { if (!(c.lat>=34.4&&c.lat<=35.8&&c.lon>=32.1&&c.lon<=34.8)) throw new Error("bbox "+c.id); if (!(c.limitKmh===null||[50,65,80].includes(c.limitKmh))) throw new Error("limit "+c.id+" "+c.limitKmh); } console.log("ok", d.filter(c=>c.limitKmh===null).length, "without limit")'`
Expected: count ≥ 50 (source has ~59 devices), unique ids = count, prints `ok`.

- [ ] **Step 3: Commit**

```bash
git add scripts/generate-cameras-cy.mjs shared/cameras-cy.json
git commit -m "feat(cameras): add generated Cyprus camera dataset"
```

### Task 2: Pure pass calculation + dataset sanity test

**Files:**
- Create: `shared/cameras.ts`
- Create: `shared/cameras.test.ts` (co-located, per `scripts/check-test-layout.mjs`; bun:test like `shared/geofence.test.ts`)

**Interfaces:**
- Consumes: `shared/cameras-cy.json` from Task 1.
- Produces:
  - `export interface SpeedCamera { id: string; name: string; city: string; lat: number; lon: number; limitKmh: number | null }`
  - `export interface CameraPoint { at: number; latitude: number; longitude: number; speedKmh: number | null }`
  - `export interface CameraPass { cameraId: string; name: string; city: string; at: number; latitude: number; longitude: number; speedKmh: number; limitKmh: number | null; exceeded: boolean }` (lat/lon = projected point on route)
  - `export function cameraPasses(points: readonly CameraPoint[], cameras: readonly SpeedCamera[]): CameraPass[]`

- [ ] **Step 1: Write the failing tests**

Fixtures (lat 34.7, lon steps of 0.001° ≈ 91.5 m):
- Exceedance by interpolation: points `[{at:0, latitude:34.7, longitude:33.0, speedKmh:40}, {at:2500, latitude:34.7, longitude:33.001, speedKmh:80}]`, camera `{id:"t1", name:"Test", city:"Lemesos", lat:34.7, lon:33.0005, limitKmh:50}` → exactly one pass, `exceeded === true`, `speedKmh` close to 60, `at` close to 1250, `longitude` close to 33.0005.
- Far camera: same route, camera at `lat:34.7017` (~189 m off) → `[]`.
- Null limit: same crossing, `limitKmh: null` → one pass, `exceeded === false`, `limitKmh === null`.
- Dedupe: two cameras 0.0003° lon apart (~27 m) on the same crossing, limits 50 and 50 → exactly one pass.
- Null speed segment: second point `speedKmh: null` → `[]` (segment cannot be interpolated).
- Empty input: `cameraPasses([], cameras)` → `[]`.
- Dataset sanity: `import camerasJson from "./cameras-cy.json"` cast to `SpeedCamera[]`; assert length ≥ 50, unique ids, every lat in [34.4, 35.8] and lon in [32.1, 34.8], every `limitKmh` is `null` or one of 50/65/80.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test shared/cameras.test.ts`
Expected: FAIL (module not found).

- [ ] **Step 3: Implement `cameraPasses` in `shared/cameras.ts`**

Header doc comment like `shared/geofence.ts:1`. No imports (haversine re-implemented inline only if needed for the CSV-side matching — not needed here; projection uses a flat metre frame: `x = lon * cos(camLatRad) * 111320`, `y = lat * 110540` approx, or exact spherical scale consistent within the function).

Per camera: iterate consecutive point pairs, skip pairs where either `speedKmh` is null; project camera onto the segment (clamped t), track minimum distance; if min ≤ 75 m, interpolate `speedKmh` and `at` at t, projected lat/lon linearly at t, `exceeded = limitKmh !== null && speed > limitKmh`. Then dedupe: sort passes by distance-to-route ascending (carry the distance in a scratch field, strip before return), greedily keep a pass only if its projected point is >100 m from every kept pass. Return in route order (by `at` ascending).

- [ ] **Step 4: Run test to verify it passes**

Run: `bun test shared/cameras.test.ts`
Expected: PASS (all cases above).

- [ ] **Step 5: Commit**

```bash
git add shared/cameras.ts shared/cameras.test.ts
git commit -m "feat(cameras): compute camera passes from drive points"
```

### Task 3: DTO field + server wiring in getDrive

**Files:**
- Modify: `shared/api-types.ts` (near `DriveDetailDto`, `:735`)
- Modify: `src/db/queries/drives.ts` (`getDrive` `:496`, return construction `:570-593`)

**Interfaces:**
- Consumes: `cameraPasses` + `SpeedCamera` from Task 2; dataset imported as `import camerasJson from "@shared/cameras-cy.json"` with `const CAMERAS_CY = camerasJson as SpeedCamera[]` (pattern of `src/api/telemetry.ts:6,20`).
- Produces: `export interface CameraPassDto { cameraId: string; name: string; city: string; at: number; latitude: number; longitude: number; speedKmh: number; limitKmh: number | null; exceeded: boolean }` and `cameraPasses: CameraPassDto[]` added to `DriveDetailDto`.

- [ ] **Step 1: Add the DTO type**

Add `CameraPassDto` next to `DriveDetailDto` and the `cameraPasses: CameraPassDto[]` field on `DriveDetailDto`. (All existing constructions of `DriveDetailDto` must now supply it — the typecheck in Step 3 finds them.)

- [ ] **Step 2: Compute passes in `getDrive`**

Read the existing downsample SELECT (`:542-568`) for exact `positions` column names/aliases and reuse them. Add one query: all rows for the drive with non-null lat/lon, ordered by `date_at`, selecting only `at` (epoch ms column), latitude, longitude, speed (km/h column) — map rows to Task 2's `CameraPoint[]` (speed may be `null`, keep it; the pure function skips those segments). Compute `cameraPasses(points, CAMERAS_CY)` (types are structurally identical to `CameraPassDto`) and add `cameraPasses` to the returned object at `:570-593`. Reconstructed/empty drives naturally yield `[]`.

- [ ] **Step 3: Typecheck + targeted tests**

Run: `bun run typecheck`
Run: `bun test shared/cameras.test.ts`
Expected: both pass. If the typecheck names other `DriveDetailDto` constructions (demo fixtures, tests), supply `cameraPasses: []` there — mechanical, not a design change.

- [ ] **Step 4: Commit**

```bash
git add shared/api-types.ts src/db/queries/drives.ts
git commit -m "feat(cameras): attach camera passes to drive detail"
```

### Task 4: DriveDetail UI — markers and list

**Files:**
- Modify: `app/components/RouteMap.tsx` (props `:13`, render effect `:124-175`)
- Modify: `app/pages/DriveDetail.tsx` (map usage `:375-409`; new section between map card and Telemetry card `:411`)

**Interfaces:**
- Consumes: `CameraPassDto[]` from Task 3 (`d.cameraPasses`).
- Produces: `RouteMap` prop `cameraPasses?: readonly { latitude: number; longitude: number; exceeded: boolean; label: string }[]` (local structural type; tooltip text built by the page, which owns units).

- [ ] **Step 1: Add markers to RouteMap**

Extend `RouteMapProps` with the optional prop above. In the existing Leaflet effect, after the polylines/start-end markers and before `fitBounds`, add one `L.circleMarker([p.latitude, p.longitude], { radius: 7, weight: 2, color: "#fff", fillColor: p.exceeded ? "#dc2626" : "#6b7280", fillOpacity: 0.9 })` per pass, `.bindTooltip(p.label)`, added to the same layer group (so `clearLayers()` on re-render removes them).

- [ ] **Step 2: Pass data + render the list in DriveDetail**

Map usage: `cameraPasses={d.cameraPasses.map(p => ({ latitude: p.latitude, longitude: p.longitude, exceeded: p.exceeded, label: `${p.name} — ${u.speed(p.speedKmh, units)}` }))}`.

New section directly after the map `Card` (only when `d.cameraPasses.length > 0`): a `Card` whose header line reads `{n} cameras · {m} over the limit` (omit the second clause when m = 0), then one row per pass in `at` order: time formatted with the same time helper the page already uses for chart times, camera name + city (muted), right-aligned `{u.speed(p.speedKmh, units)}{p.limitKmh != null ? ` / ${u.speed(p.limitKmh, units)}` : ""}` with the row's speed in red (`text-red-600`-style class already used in the app) when `p.exceeded`. Footer source line: "Camera locations: CyNAP (CC BY 4.0), OpenStreetMap contributors (ODbL). Speed at camera is interpolated from 2.5 s samples."

- [ ] **Step 3: Typecheck + build**

Run: `bun run typecheck`
Run: the `build` script from `package.json` (confirm its exact name there first).
Expected: both pass.

- [ ] **Step 4: Commit**

```bash
git add app/components/RouteMap.tsx app/pages/DriveDetail.tsx
git commit -m "feat(cameras): show camera passes on drive detail"
```

### Task 5: Manual verification on a real drive

**Files:** none (verification only)

- [ ] **Step 1: Run the app against a database containing a drive that passes a known Cyprus junction camera** (any stored Limassol/Nicosia drive crossing a DATEX-listed junction, e.g. Franklin Roosevelt & Omonoia, Limassol).

- [ ] **Step 2: Open that drive's detail page and check:** markers sit on the route line at the junction; list times/speeds match the passes; a pass over the limit is red in both places; a drive with no camera passes renders no camera section and no markers.

Expected: matches the spec's manual check. Report what was verified and on which drive; real-car behaviour beyond the stored samples is not checked (per project convention for provider-adjacent work).
