/**
 * The service worker: what makes the installed app start without a network and
 * survive a dead spot — which, for something you open in a car park, is the
 * whole point of installing it.
 *
 * It is deliberately not built by Vite. The two placeholders below are filled in
 * by the `service-worker` plugin in `vite.config.ts`, which knows the hashed
 * filenames the build just produced; until it runs they are strings, so this file
 * stays valid JavaScript that lint and an editor can both read.
 *
 * Two rules keep this honest:
 *
 *   - `/api/*` is not touched at all — not cached, and not answered. Every
 *     response under it is either the logbook or a signed-in user's export, so
 *     nothing user-specific is ever written to a cache the next person to open
 *     this browser could read. What the cache holds is the shell and the bundle,
 *     which are the same bytes for every visitor and for a signed-out one.
 *   - Leaving it unanswered is also what keeps the CSV and GPX download links
 *     working. Clicking one is a navigation, and the navigation branch below
 *     falls back to the app shell — so on a slow connection a download would
 *     otherwise arrive as an HTML file named `drive.gpx`.
 *
 * Map tiles are the one thing from another origin it keeps, in a cache of
 * their own (see `tile` below).
 */

/** @type {string[]} filled in at build time — every asset of this build, plus "/". */
const PRECACHE = "__PRECACHE__";
/** Keyed off the file list *and* this file, so either changing retires the old cache. */
const CACHE = "evbook-__VERSION__";

/** How long a navigation waits for the network before the cached shell answers. */
const SHELL_TIMEOUT_MS = 2500;

/**
 * Map tiles outlive a build: they are the same pictures whichever version drew
 * them, so this cache is not keyed off the version and `activate` leaves it be.
 * The suffix is for a change to what an entry holds.
 */
const TILE_CACHE = "evbook-tiles-v1";
/** Roughly 30–40 MB of OpenStreetMap tiles; the oldest written go first. */
const TILE_LIMIT = 2000;
/** A tile younger than its own max-age is used without asking; this when it names none. */
const TILE_FRESH_MS = 24 * 60 * 60 * 1000;
/** After that it is still shown while a fresh one is fetched, up to OSM's stale-while-revalidate. */
const TILE_STALE_MS = 7 * 24 * 60 * 60 * 1000;
/** When the tile was fetched, on the copy kept here; a CORS response hides its Date. */
const FETCHED_AT = "x-evbook-fetched-at";
/** Trim the cache every so many writes rather than listing it on each one. */
const TRIM_EVERY = 50;
let writesSinceTrim = 0;

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      // `reload` so a stale HTTP cache entry cannot be promoted into the shell.
      await cache.addAll(PRECACHE.map((url) => new Request(url, { cache: "reload" })));
      // Take over from the previous worker now rather than waiting for every tab
      // to close. Safe here because the build is a single bundle: there are no
      // lazily-imported chunks for an already-open page to ask for after its
      // deploy has been swept away.
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) if (key !== CACHE && key !== TILE_CACHE) await caches.delete(key);
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const request = event.request;
  if (request.method !== "GET") return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) {
    if (isTile(request, url)) event.respondWith(tile(request, event));
    // Anything else from elsewhere is someone else's cache policy.
    return;
  }
  if (url.pathname.startsWith("/api/") || url.pathname === "/health_check") return;
  // The browser fetches this outside the fetch handler when it checks for an
  // update, so a copy in here would never be the one that matters — but it would
  // be a stale copy of the worker sitting in the worker's own cache. Skip it.
  if (url.pathname === "/sw.js") return;

  if (request.mode === "navigate") event.respondWith(shell(request));
  else event.respondWith(asset(request, event));
});

/**
 * Navigations go to the network first so a deploy is picked up on the next load
 * rather than the one after it, and so a rebuild during `bun run dev` shows up
 * immediately. The cached shell steps in when the network fails or dawdles —
 * every route renders the same `index.html`, so it is always the right answer.
 */
async function shell(request) {
  const network = fetch(request);
  // Losing the race below does not cancel the fetch, and a rejection nobody is
  // listening for is an unhandled one. This is that listener; the `catch` on the
  // race is what actually decides the answer.
  network.catch(() => {});
  let response;
  try {
    response = await Promise.race([
      network,
      new Promise((_, reject) => setTimeout(() => reject(new Error("timeout")), SHELL_TIMEOUT_MS)),
    ]);
  } catch {
    return (await caches.match("/", { cacheName: CACHE })) ?? Response.error();
  }
  // A proxy's 502 while the server restarts is no better than no network: the
  // shell opens and says what is wrong, where the error page would only stare.
  if (response.status >= 500) return (await caches.match("/", { cacheName: CACHE })) ?? response;
  return response;
}

/**
 * The bundle, the icons and the manifest: cache first. Their names carry a
 * content hash, so a cached one is never the wrong one, and a name that is not
 * in the cache is from a build this worker has not installed — fetch it, and
 * keep it, so a font or an image reached for later is there offline too.
 */
async function asset(request, event) {
  const cached = await caches.match(request, { cacheName: CACHE });
  if (cached) return cached;

  const response = await fetch(request);
  // A file that is not there comes back as the SPA fallback — index.html with a
  // 200 — and kept under the asset's name it would answer for that file for as
  // long as this build's cache lives. No asset this reaches is HTML.
  const html = (response.headers.get("content-type") ?? "").startsWith("text/html");
  if (response.ok && response.type === "basic" && !html) {
    const copy = response.clone();
    // Not awaited: the page should not wait on the disk write. `waitUntil` keeps
    // the worker alive until it lands, and a full disk is not the page's problem.
    event.waitUntil(
      caches
        .open(CACHE)
        .then((cache) => cache.put(request, copy))
        .catch(() => {}),
    );
  }
  return response;
}

/**
 * A map tile: an image the maps ask for in CORS mode (`app/lib/tiles.ts` sets
 * `crossOrigin`), at a `{z}/{x}/{y}` path. Nothing else the app loads from
 * another origin is both, so this holds for whichever provider the owner set.
 */
function isTile(request, url) {
  return request.destination === "image" && request.mode === "cors" && /\/\d+\/\d+\/\d+(@2x)?\.\w+$/.test(url.pathname);
}

/**
 * Tiles: kept here so a map seen once draws again in a dead spot, and so OSM
 * is not asked for the same tile on every visit — its tile servers are run by
 * volunteers and throttle the instances that ask too much.
 *
 * The rules are OSM's own cache headers: a tile younger than its max-age is
 * used as it is; one up to a week old is used while a fresh copy is fetched
 * behind it; anything older waits for the network, and is only used if the
 * network fails.
 *
 * What the cache shows is which parts of the map were looked at, which the
 * browser's own HTTP cache already holds too. Signing out clears it
 * (`Shell.tsx`), with the rest of what was read while signed in.
 */
async function tile(request, event) {
  const cache = await caches.open(TILE_CACHE);
  const cached = await cache.match(request);
  const age = cached ? Date.now() - Number(cached.headers.get(FETCHED_AT) ?? 0) : Infinity;

  if (cached && age < freshFor(cached)) return cached;
  if (cached && age < TILE_STALE_MS) {
    event.waitUntil(refreshTile(cache, request).catch(() => {}));
    return cached;
  }
  try {
    const response = await refreshTile(cache, request, event);
    // A refusal (OSM answers a throttled instance with 429 or 403) is no
    // better than no network when an older picture of the same place is here.
    return !response.ok && cached ? cached : response;
  } catch (error) {
    if (cached) return cached;
    throw error;
  }
}

/** Fetches the tile, keeps a good answer, and returns what the network said. */
async function refreshTile(cache, request, event) {
  const response = await fetch(request);
  if (!response.ok || response.type !== "cors") return response;
  const body = await response.clone().blob();
  const kept = new Response(body, {
    status: response.status,
    statusText: response.statusText,
    headers: {
      "content-type": response.headers.get("content-type") ?? "image/png",
      "cache-control": response.headers.get("cache-control") ?? "",
      [FETCHED_AT]: String(Date.now()),
    },
  });
  const write = cache
    .put(request, kept)
    .then(() => (++writesSinceTrim >= TRIM_EVERY ? trimTiles(cache) : undefined))
    .catch(() => {});
  // From a background refresh the caller already waits on this whole function.
  if (event) event.waitUntil(write);
  else await write;
  return response;
}

/**
 * The tile's own max-age, if it gives one, else a day — counted from when it
 * was fetched here, since the Age a CDN adds is not a header CORS lets us read.
 */
function freshFor(response) {
  const match = /max-age=(\d+)/.exec(response.headers.get("cache-control") ?? "");
  return match ? Math.min(Number(match[1]) * 1000, TILE_STALE_MS) : TILE_FRESH_MS;
}

/** Drops the oldest tiles past the limit: `keys()` lists entries in the order they were written. */
async function trimTiles(cache) {
  writesSinceTrim = 0;
  const keys = await cache.keys();
  for (const key of keys.slice(0, Math.max(0, keys.length - TILE_LIMIT))) await cache.delete(key);
}
