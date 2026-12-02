import { readFile } from "node:fs/promises";
import { basename, extname, join, resolve, sep } from "node:path";
import type { AssetFetcher } from "../env";
import { resolveInside } from "./paths";

/**
 * Serves the Vite build the way Workers Assets does: exact files with
 * immutable caching for the fingerprinted bundles, and `index.html` for every
 * other path — the `single-page-application` fallback the SPA router and the
 * service worker's precache both assume. The worker-first routing question
 * doesn't exist here: on Node everything goes through Hono first, and only its
 * `notFound` reaches this.
 */

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".webmanifest": "application/manifest+json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8",
  ".map": "application/json",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
};

export function fileAssets(directory: string): AssetFetcher {
  const root = resolve(directory);
  const fingerprinted = join(root, "assets") + sep;

  const serve = async (path: string, cacheControl?: string): Promise<Response | null> => {
    // Any ../ the decode produced is collapsed here, and a path that ends up
    // outside the directory (a sibling with the same prefix included) is refused.
    const resolved = resolveInside(root, path);
    if (resolved === null) return null;
    // `_headers` is for Cloudflare, which reads it and never serves it; the
    // app sends the same headers itself here (src/api/securityHeaders.ts).
    // Checked on the resolved path, so `//_headers` or `/%2F_headers` cannot
    // spell their way past it, and without case, so `/_HEADERS` cannot either
    // on a case-insensitive filesystem (macOS, Windows).
    if (basename(resolved).toLowerCase() === "_headers") return null;
    try {
      const body = await readFile(resolved);
      return new Response(new Uint8Array(body), {
        headers: {
          "content-type": CONTENT_TYPES[extname(resolved)] ?? "application/octet-stream",
          // Vite fingerprints everything under assets/, so those never change
          // under their name; the rest (sw.js, manifest, icons) must revalidate.
          // Judged on the resolved file, so `/assets/..%2Findex.html` cannot
          // get the shell cached for a year.
          "cache-control":
            cacheControl ??
            (resolved.startsWith(fingerprinted)
              ? "public, max-age=31536000, immutable"
              : "public, max-age=0, must-revalidate"),
        },
      });
    } catch {
      return null;
    }
  };

  return {
    async fetch(request: Request): Promise<Response> {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("method not allowed", { status: 405 });
      }
      let pathname: string;
      try {
        pathname = decodeURIComponent(new URL(request.url).pathname);
      } catch {
        return new Response("bad request", { status: 400 });
      }

      if (pathname !== "/" && !pathname.endsWith("/")) {
        const file = await serve(pathname);
        if (file) return file;
      }

      // SPA fallback: every unknown path renders the shell and the client
      // router takes it from there. Never cached, so a deploy shows up on the
      // next navigation.
      const shell = await serve("/index.html", "no-cache");
      return shell ?? new Response("not found", { status: 404 });
    },
  };
}
