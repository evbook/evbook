/**
 * Registers `/sw.js`, which the build emits (see `vite.config.ts`).
 *
 * Only from a build. `bun run dev:app` serves the app out of Vite's memory and
 * has no `sw.js` to register at all — and it tears down any worker it does find
 * rather than just declining to add one, so that a build previously served on
 * the dev server's own origin cannot leave one behind answering for files that
 * no longer exist.
 */
export function registerServiceWorker() {
  if (!("serviceWorker" in navigator)) return;

  if (!import.meta.env.PROD) {
    void navigator.serviceWorker.getRegistrations().then((all) => all.forEach((r) => void r.unregister()));
    return;
  }

  // After `load`, so registering never competes with the first render for
  // bandwidth — the point of the worker is the *next* visit.
  window.addEventListener("load", () => {
    // A failure here costs nothing that matters: an unregistered worker just
    // means no offline shell, and the app is already running.
    void navigator.serviceWorker.register("/sw.js").catch(() => {});
  });
}

/**
 * Empties the service worker's map-tile cache (`sw.js`), on sign-out: which
 * parts of the map were looked at is something read while signed in. By prefix,
 * so a later `evbook-tiles-v2` is covered too. Best effort — `caches` is
 * missing on plain http and a failure leaves only map pictures behind.
 */
export async function clearTileCache() {
  try {
    if (!("caches" in self)) return;
    for (const key of await caches.keys()) if (key.startsWith("evbook-tiles")) await caches.delete(key);
  } catch {
    // Nothing to do about it.
  }
}
