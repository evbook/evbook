# Speed cameras (Cyprus) — retrospective exceedance per drive

Date: 2026-12-25
Status: approved approach A (compute on read, static JSON dataset)

## Intent

The owner wants to know, retrospectively and theoretically, where they
exceeded the limit at a fixed speed camera. The app already records one
`positions` row per Tesla poll while driving (2.5 s: epoch ms, WGS84
lat/lon, km/h). Camera passes are derived from those samples on read;
nothing is persisted and no live alerting is involved.

## Goals

- On a drive detail page, show each fixed-camera pass in Cyprus:
  time, camera name/city, interpolated speed at the camera, the camera's
  limit, and whether the speed was over the limit.
- Markers on the existing `RouteMap`: red for over the limit, grey for
  within the limit.
- Old drives are covered immediately (calculation is on read).

## Non-goals / anti-goals

- Not legal proof of a violation: sampling is every 2.5 s (~35 m at
  50 km/h, ~70 m at 100 km/h), so speed at the camera is interpolated.
  UI shows facts (speed vs limit), no fine/violation wording.
- No direction filtering in v1: a camera facing the opposite carriageway
  can produce a false pass. Accepted for v1.
- No mobile cameras (20 in Cyprus, not in any static list).
- No all-roads speed-limit exceedance (approach C, rejected below).
- No statistics across drives, no Trips-page surface, no other countries.

## Approaches considered

- **A. Compute on read from a static JSON dataset (chosen).** Dataset in
  `shared/cameras-cy.json` like `shared/surveys.json`; a pure function
  derives passes per drive. No migration, dataset swaps are free,
  retroactive. Cost per drive is trivial (~hundreds of points × ~59
  cameras).
- **B. Persist `camera_passes` events at drive close (+ backfill).**
  Faster cross-drive stats and stable history, but a migration and
  recomputation whenever the dataset or algorithm changes. Revisit only
  if cross-drive stats are needed.
- **C. Exceedance everywhere via a road speed-limit network +
  map matching.** Correct full picture but an order of magnitude more
  work (road network data, matching 2.5 s GPS). Rejected for now.

### Data sources considered

- **CyNAP DATEX II XML (chosen as base).**
  `https://fixcyprus.cy/gnosis/open/api/nap/datasets/traffic_enforcement_cameras/`
  — official, CC-BY-4.0, no key, live endpoint (publication 2026-12-24:
  ~59 devices with id, EN/EL name, city, coordinates; road cameras carry
  NB/SB/EB/WB, junction cameras FC1–FC4). No speed limit field, and a few
  duplicate/mislabelled entries exist in the source itself.
- **OpenStreetMap `highway=speed_camera` nodes (chosen for limits).**
  74 nodes for Cyprus (e.g. via speedcams.world `cy-all.csv`, ODbL),
  `maxspeed` on most (50, some 65/80), missing on some.
- OSM `Relation:enforcement`: only 6 in the Cyprus bbox, all
  `traffic_signals` — no direction/maxspeed data. Useless here.
- HERE Safety Cameras API: richest single source (`speedLimit`,
  `drivingDirection` 0–359, `directionType`, type, timestamp; Cyprus in
  the supported list) but commercial: bearer token, contract, unpublished
  pricing, runtime dependency for 59 cameras. Rejected for v1.
- TomTom: does not offer speed-camera service in Cyprus (states local law
  bars warning systems). SCDB.info: paid POI files (€9.95/yr), licence
  for embedding unclear. Both rejected.

## Design

### Dataset: `shared/cameras-cy.json`

One-off generation (script under `scripts/`, following the
`generate-migrations.mjs` pattern; output is a committed JSON, reviewed
as data):

1. Fetch the DATEX II XML; extract per device: official id, EN name,
   city, latitude, longitude. (Regex extraction is acceptable for a
   one-off generator over a stable feed; the committed JSON is the
   artifact.)
2. Fetch the OSM Cyprus camera CSV; for each official camera take the
   nearest OSM node within 75 m and copy its `maxspeed` as `limitKmh`;
   no match → `limitKmh: null`.
3. Write `shared/cameras-cy.json` sorted by lat/lon.

Entry shape: `{ id, name, city, lat, lon, limitKmh, fineFromKmh }` (limit in km/h or
`null`). Attribution: CC-BY-4.0 (CyNAP/Ministry of Transport) and ODbL
(OSM) noted in a comment/README of the generation script; both licences
allow this use with attribution.

Refreshing the dataset = re-running the script and committing the diff.

### Pass calculation: `shared/cameras.ts`

Pure function next to `shared/geofence.ts`
(`haversineMeters` already exists there):

```
cameraPasses(points: DrivePointDto[], cameras): CameraPassDto[]
```

For each camera:

1. Project the camera onto every route segment in a local flat frame
   (x from lon·cos(lat0), y from lat, metres), clamped t in [0,1];
   keep the segment with the smallest distance.
2. If that distance ≤ 75 m it is a pass. Speed and time are interpolated
   at t between the segment endpoints (odometer-backed Hermite profile
   where odometer readings allow, linear otherwise).
3. `exceeded = speedKmh > threshold`, where `threshold` is the camera's
   `fineFromKmh` baked into the dataset at generation time (falling back
   to `limitKmh` when absent) — the Cyprus police allowance today; each
   future country's generator bakes its own, runtime stays agnostic.

Dedupe: junction devices (FC1–FC4, NB/SB pairs) sit within tens of
metres of each other and one crossing would otherwise report 2–4 passes.
After collecting passes, sort by distance ascending and greedily keep a
pass only if its projected point is >100 m from every kept pass
(closest camera wins the crossing).

`CameraPassDto`: `{ cameraId, name, city, at, lat, lon, speedKmh,
limitKmh (number|null), exceeded }` where lat/lon are the projected
point on the route (marker sits on the line, not beside it).

### Server

`getDrive` (`src/db/queries/drives.ts`) computes passes from the
full-resolution positions it already loads (before the 500-point
downsample used for the DTO polyline) and attaches `cameraPasses` to the
drive detail DTO (`shared/api-types.ts`). No schema change, no new
endpoint.

### UI (DriveDetail only)

- `RouteMap` gains optional camera markers at pass points: red when
  `exceeded`, grey otherwise.
- Below the map, a list sorted by time: time, camera name (city),
  `speed / limit` (limit omitted when `null`), delta highlighted when
  exceeded. A summary line such as "5 cameras · 2 over" when there is at
  least one pass. Strings follow the app's existing UI language.
- No passes → nothing rendered (no empty section).

## Tests

- Unit tests for `cameraPasses` (targeted, pure):
  - straight route crossing a camera between two samples: interpolated
    speed over the limit → `exceeded`, correct interpolated time/point;
  - camera farther than 75 m from every segment → no pass;
  - `limitKmh: null` → pass with `exceeded: false`;
  - two cameras at the same junction → one pass (closest wins).
- Dataset sanity test or script check: count ≥ 50, all coordinates inside
  the Cyprus bounding box, every `limitKmh` either `null` or an integer
  in 30..100 (OSM Cyprus values present: 40, 50, 65, 80).
- Manual check on one real drive through a known Limassol/Nicosia
  junction camera.

## Builder calls made here

- Radius 75 m and dedupe distance 100 m: chosen against GPS noise plus
  camera offset from the carriageway, and junction device spacing.
- Enforcement tolerance applied via `fineFromKmh` baked per country at
  dataset generation: Cyprus allowance is urban limits (≤65) at 10% + 2 km/h,
  interurban limits (≥80) at 20% (e.g. limit 50 fines from 58, limit 100
  from 121). The posted limit is still what the UI shows next to the speed.
  Adding a country = its generator config (sources + tolerance) and its
  JSON added to the merged dataset in `drives.ts`; no runtime country logic.
- DriveDetail only; Trips/Statistics surfaces deferred.

## Risks

- DATEX II source has a few duplicate/mislabelled entries (same
  coordinates under two ids, reused names). Acceptable for v1; the JSON
  diff on refresh makes them visible.
- Opposite-direction false passes (see non-goals).
- Dataset staleness: official feed updates less than yearly per its own
  metadata, despite a 2026-12-24 publication timestamp.
