import type { MiddlewareHandler } from "hono";
import { secureHeaders } from "hono/secure-headers";

/**
 * The hash of the one inline script in `app/index.html`, the theme resolved
 * before first paint. `securityHeaders.test.ts` fails when the script changes
 * and this does not.
 */
export const THEME_SCRIPT_HASH = "'sha256-8ylCZ7WTQOulbf1lOLwYPZudXZlkI9aF1Lk18PYOcBY='";

/**
 * The headers every response carries. Two places send them and must agree:
 * this middleware, for everything that passes the app (the API on both
 * runtimes, and the SPA too on Node), and `app/public/_headers`, for the SPA
 * on Cloudflare, where Workers Assets serves it without running the Worker.
 * `securityHeaders.test.ts` compares the two.
 *
 * - Framing is refused twice: `X-Frame-Options` for older browsers, and
 *   `frame-ancestors`, which a report-only policy cannot enforce, as its own
 *   enforced policy.
 * - `strict-origin-when-cross-origin` rather than `same-origin`: the map
 *   tiles come from tile.openstreetmap.org, whose usage policy asks web pages
 *   to send a Referer and forbids a policy that suppresses it. Another origin
 *   sees the instance's origin and never a page's path.
 * - The full Content-Security-Policy is report-only for now: the browser
 *   console names what it would block, and the map tile hosts and inline
 *   styles it needs can be confirmed before it is enforced. The tile host is
 *   in `connect-src` as well as `img-src` because the service worker fetches
 *   tiles itself (app/sw.js). An owner's own `MAP_TILE_URL` host is not in
 *   either: `_headers` is a static file, so enforcing this policy needs the
 *   SPA's headers to come from the Worker, or that host to be added by hand.
 * - Hono's other defaults are off on purpose: HSTS belongs to whoever
 *   terminates TLS, and the cross-origin isolation headers change behaviour
 *   that nothing here has been tested against.
 */
const common = secureHeaders({
  xFrameOptions: "DENY",
  xContentTypeOptions: true,
  referrerPolicy: "strict-origin-when-cross-origin",
  contentSecurityPolicy: { frameAncestors: ["'none'"] },
  contentSecurityPolicyReportOnly: {
    defaultSrc: ["'self'"],
    scriptSrc: ["'self'", THEME_SCRIPT_HASH],
    styleSrc: ["'self'", "'unsafe-inline'"],
    // The bare host OSM's tile policy asks for (shared/mapTiles.ts).
    imgSrc: ["'self'", "data:", "blob:", "https://tile.openstreetmap.org"],
    connectSrc: ["'self'", "https://tile.openstreetmap.org"],
    fontSrc: ["'self'"],
    manifestSrc: ["'self'"],
    workerSrc: ["'self'"],
    objectSrc: ["'none'"],
    baseUri: ["'self'"],
    formAction: ["'self'"],
    frameAncestors: ["'none'"],
  },
  crossOriginResourcePolicy: false,
  crossOriginOpenerPolicy: false,
  originAgentCluster: false,
  strictTransportSecurity: false,
  xDnsPrefetchControl: false,
  xDownloadOptions: false,
  xPermittedCrossDomainPolicies: false,
  xXssProtection: false,
  removePoweredBy: true,
});

/**
 * `common`, keeping a stricter policy a route set for its own answer (the
 * documents it serves back): that one is enforced, with framing refused on top.
 */
export const securityHeaders: MiddlewareHandler = async (c, next) => {
  let own: string | null = null;
  await common(c, async () => {
    await next();
    own = c.res.headers.get("content-security-policy");
  });
  if (own) c.res.headers.set("content-security-policy", `${own}; frame-ancestors 'none'`);
};
