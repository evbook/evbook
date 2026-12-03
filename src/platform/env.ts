import type { DocumentBucketKind, InstancePlatform } from "@shared/api-types";
import type { Actors, BlobStore, MqttPublisher, SqlDatabase } from "./ports";

/**
 * The provider-neutral shape the app runs against. Each entrypoint —
 * `src/index.ts` on Cloudflare, `src/platform/node/main.ts` on a VPS — builds
 * one of these and hands it to the Hono app and the cron body.
 */

/**
 * The string configuration, names unchanged from the wrangler vars so the
 * modules reading them (`isDemo`, `isDevAutoLogin`, the Tesla and geocoder
 * clients) work against either provider. All of them default to "" — the app
 * treats an empty value as "not configured" everywhere, including the two
 * secrets, which is what drives the first-run setup screen.
 */
export interface AppConfig {
  APP_PASSWORD: string;
  ENCRYPTION_KEY: string;
  TESLA_API_HOST: string;
  TESLA_AUTH_ISSUER: string;
  /**
   * Override the Volvo Cars API host. Empty = https://api.volvocars.com on
   * Node, https://volvo-api.evbook.app on Cloudflare (see CLOUDFLARE_API_HOST).
   */
  VOLVO_API_HOST: string;
  /** Override the Volvo ID issuer; empty = https://auth.volvocars.com/realms/volvocars. */
  VOLVO_AUTH_ISSUER: string;
  /** EVBook's Volvo account linking; empty = https://volvo.evbook.app, "off" = own application only. */
  VOLVO_LINK_URL: string;
  DEV_AUTOLOGIN: string;
  NOMINATIM_HOST: string;
  ELEVATION_HOST: string;
  IMPORT_TICK_DELAY_MS: string;
  DEMO: string;
  /** Override the tag listing the update check reads; empty = the real GitHub. */
  GITHUB_API_HOST: string;
  /** Which release channel to follow; empty = "stable". */
  UPDATE_CHANNEL: string;
  /** "true" and the instance never asks GitHub anything. */
  DISABLE_UPDATE_CHECK: string;
  /** The repository whose deploy workflow installs updates; empty = the release repo. */
  UPDATE_REPO: string;
  /** A GitHub token allowed to dispatch that workflow; empty = no Install button. */
  UPDATE_GITHUB_TOKEN: string;
  /** Override the OTLP collector telemetry is exported to; empty = the project default. */
  TELEMETRY_ENDPOINT: string;
  /** The maps' tile URL template; empty = OpenStreetMap (shared/mapTiles.ts). */
  MAP_TILE_URL: string;
  /** Credit for those tiles, plain text; empty = the tile host's name. */
  MAP_TILE_ATTRIBUTION: string;
  /** "true" turns on the MCP server and the OAuth it signs in with (docs/mcp.md); anything else leaves both off. */
  MCP: string;
}

/** Serves the built SPA; the Workers `Fetcher` binding satisfies this shape. */
export interface AssetFetcher {
  fetch(request: Request): Promise<Response>;
}

export interface AppEnv extends AppConfig {
  /** Which entrypoint built this: the Worker or the Node server. */
  platform: InstancePlatform;
  DB: SqlDatabase;
  actors: Actors;
  assets: AssetFetcher;
  /**
   * The optional home for uploaded documents besides the database
   * (src/api/documents.ts): the R2 bucket on Cloudflare — null when the deploy
   * found R2 not enabled on the account (cloudflare.config.ts) — and a
   * directory of files on Node, which is always there.
   */
  bucket: DocumentBucket | null;
  /** The MQTT publisher (docs/mqtt.md): the Node server's; null on Cloudflare, which never publishes. */
  mqtt: MqttPublisher | null;
  /**
   * Who sent `request`, when the runtime can vouch for it: Cloudflare's
   * `cf-connecting-ip`, or on Node the address a reverse proxy it was told to
   * trust appended (TRUST_PROXY). null otherwise — a header anyone can set is
   * no address. Sign-in throttling (src/core/loginThrottle.ts) locks only an
   * address that came from here.
   */
  clientAddress(request: Request): string | null;
  /**
   * The address of the socket `request` came in on, where the runtime has one:
   * the Node server's. Cloudflare has none to give; there a request always
   * comes through its edge.
   */
  peerAddress?(request: Request): string | undefined;
  /**
   * The origin the client used to reach this instance, `https://evbook.example`:
   * what OAuth names as its issuer and the MCP server as its resource. The
   * request's own URL on Cloudflare; on Node behind a proxy it trusts
   * (TRUST_PROXY), the scheme the proxy says the client used, since the proxy
   * itself usually talks plain http to the server.
   */
  publicOrigin(request: Request): string;
}

export interface DocumentBucket {
  kind: DocumentBucketKind;
  store: BlobStore;
}
