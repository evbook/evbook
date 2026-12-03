# MCP server — proposal

**Status:** built. [docs/mcp.md](../mcp.md) is the user guide and describes
what shipped. Where the build differs from this plan, mcp.md is right:

- `/mcp` does not check `Origin`. It never takes a cookie, so a foreign page
  has nothing to borrow, and browser-based clients need CORS anyway; every
  public endpoint answers any origin.
- 2025-era clients get the SDK's stateless streamable transport with JSON
  answers; the 2026 revision goes to its `createMcpHandler`.
- The tools are `get_preferences` and the thirteen in mcp.md; `get_preferences`
  was added so a model knows the owner's currency, time zone and units.
- Registration is capped at 50 unapproved apps an hour across the instance,
  not per IP. RFC 7009 revocation (`/oauth/revoke`) was added.
- The consent page talks to `GET /api/v1/oauth/request` and
  `POST /api/v1/oauth/decision`, both behind the session.
- On Node, the issuer follows `X-Forwarded-Proto` behind a trusted proxy
  (`TRUST_PROXY=true`).

Let an AI assistant answer questions about the owner's own data: "how much did
charging cost last month", "what was my longest trip this summer", "is the car
plugged in". EVBook exposes a read-only [Model Context Protocol](https://modelcontextprotocol.io)
server at `/mcp`, and the assistant signs in to it with OAuth 2.1, the way the
MCP spec describes.

Constraints, from the rest of EVBook:

- **Both runtimes.** Everything runs on Cloudflare Workers and on Node/Docker
  (`src/platform/`). No Cloudflare-only library on the request path.
- **Workers Free plan.** No new Durable Object class, no KV, and a tool call must
  not wake a car's Durable Object unless it needs live state.
- **Read-only.** No tool changes data or sends anything to a car.
- **One owner.** EVBook has one password (`APP_PASSWORD`) and no user accounts.
  OAuth here only answers "is this the owner, and did they approve this app".
- **Off by default.** The whole feature sits behind one flag (§0). An instance
  that doesn't turn it on exposes no new endpoint.

---

## 0. Feature flag: `MCP`

A string var like the others in `AppConfig` (`src/platform/env.ts`): `"true"`
turns the feature on, and anything else, including the default `""`, leaves it
off. It's set as a Worker var or in `.env`, like `DISABLE_UPDATE_CHECK`.

- **Wiring:** the `AppConfig` field, `wrangler.jsonc` `vars` and
  `cloudflare.config.ts` (kept in parity), `src/platform/cloudflare/env.ts`,
  `src/platform/node/config.ts`, `.env.example`, and one helper `isMcpEnabled(env)`
  in `src/api/mcp/flag.ts`. Nothing else reads the var.
- **When off:** `/mcp`, `/oauth/*`, both `/.well-known/oauth-*` documents and the
  `/api/v1/oauth/*` routes answer 404, exactly as if they didn't exist. One Hono
  middleware on those route groups does this, not a check inside each handler.
  The migration still runs, so the tables exist either way and turning the flag on
  needs no deploy step beyond the var.
- **Turning it off later** keeps the grants in D1 but refuses them at once, since
  every request goes through the 404 first. Turning it back on restores them,
  unless the password changed in between (§3.4). Revoke individual apps in
  Settings first to cut them off for good.
- **SPA:** `GET /api/v1/session` gains `mcp: boolean`. The "Connected apps" card
  and the `/oauth/authorize` page render only when it's true. Otherwise the
  authorize route shows the normal not-found page.
- **Demo:** the demo's config sets `MCP=true` (§2.2).

---

## 1. Why OAuth 2.1 and not API tokens

| | API tokens (`Authorization: Bearer evb_…`) | OAuth 2.1 |
|---|---|---|
| claude.ai, ChatGPT, mobile connectors | no: these only connect through OAuth | yes |
| Claude Code, Claude Desktop, Cursor | yes, by pasting a secret into a config file | yes: paste the URL, sign in in the browser |
| Secret lifetime | long-lived, copied around | 1 h access tokens, rotating refresh tokens |
| Work | ~1 day | ~1 week, mostly tests |

OAuth reaches every client, so EVBook builds only that. API tokens stay what the
[Home Assistant proposal](home-assistant.md#11-api-tokens) needs them for:
headless integrations that can't open a browser. They are not part of this plan.

Rejected:

- **`@cloudflare/workers-oauth-provider`.** It works well but only runs on
  Cloudflare and stores grants in KV. The pieces it saves us from writing are small
  for one owner (§3), and D1 already runs on both runtimes.
- **Cloudflare Access in front of `/mcp`.** Fine for one instance, but every
  self-hoster would need a Zero Trust account and setup.
- **The Agents SDK's `McpAgent`.** A Durable Object per MCP session, Cloudflare
  only. A read-only server needs no session state (§2.1).

---

## 2. The MCP server

### 2.1 Transport

- Streamable HTTP, **stateless**: `POST /mcp` takes a JSON-RPC message and
  answers with JSON. No `Mcp-Session-Id`, no server-sent events: `GET /mcp`
  answers 405, which the spec allows. Each request is independent, so it costs one
  Worker request and a few D1 reads.
- Built with the official SDK v2 (`@modelcontextprotocol/server`, its only
  dependency is zod, which EVBook already has) and its
  `WebStandardStreamableHTTPServerTransport`, mounted as a Hono route in
  `src/app.ts`, so Node gets it for free. Measured 2026-12-02, a one-tool server
  bundled with `bun build --minify`, beyond zod alone: official v2 +55 KB gzip,
  `tmcp` +27 KB, `mcp-lite` +8 KB. All are far under the Free plan's 3 MB
  limit. The official SDK wins because it tracks the spec, and `mcp-lite` hasn't
  been released since 2025-11. Check cold-start CPU before merging.
- `/mcp` sits **outside `/api`**: the cookie middleware and
  `rejectCrossSiteWrites` don't apply to it. It has its own checks, in order:
  1. If an `Origin` header is present, it must be this instance's own origin
     (the spec's DNS-rebinding rule). Clients that aren't browsers send none.
  2. A valid `Authorization: Bearer` access token (§3.4), or a 401 with
     `WWW-Authenticate: Bearer resource_metadata="<origin>/.well-known/oauth-protected-resource"`.
     The session cookie is never accepted here.

### 2.2 Tools

Thin wrappers over the queries the SPA already uses (`src/db/queries/*`), with
zod input schemas. Every tool is annotated `readOnlyHint: true`.

| Tool | Backed by | Wakes a DO? |
|---|---|---|
| `list_cars` | `cars` table | no |
| `car_status` (one car) | `actors.vehicle(id).getSummary()` | **yes**, one call |
| `list_drives` (date range, car, place, limit) | `listDrives` | no |
| `get_drive` | `getDrive`, without the track | no |
| `list_charges` / `get_charge` | `src/db/queries/charges.ts` | no |
| `statistics` (period, car) | `src/db/queries/stats` | no |
| `list_trips` | `src/db/queries/trips.ts` | no |
| `list_places` (geofences and frequent addresses) | geofences, address queries | no |

- **No GPS tracks, no raw positions.** They are large, and they are the most
  sensitive data EVBook holds. Drives and charges give addresses and geofence
  names, which is what a question needs.
- Results are compact JSON with units in field names (`distance_km`,
  `energy_kwh`, `cost`, plus the currency) and a hard row limit (default 50, max
  500) with a `next_cursor`.
- `car_status` is the only DO call. It runs only when asked, so it does not
  defeat parked-car eviction the way polling `/summaries` would.
- No tool reads documents (`src/api/documents.ts`): uploaded files stay in the
  app.
- Demo mode (`DEMO=true` and `MCP=true`): `/mcp` needs no token and serves the
  fixture world. `demo.evbook.app/mcp` then works as "try EVBook in Claude"
  without installing anything. The OAuth endpoints answer 404 in demo mode, so
  clients connect without a sign-in.

---

## 3. OAuth 2.1

EVBook is both the **authorization server** and the **resource server**. Every
endpoint below is a Hono route; state lives in D1.

### 3.1 Discovery

| Path | Spec | Says |
|---|---|---|
| `/.well-known/oauth-protected-resource` (and `…/mcp`) | RFC 9728 | resource `<origin>/mcp`, authorization server `<origin>` |
| `/.well-known/oauth-authorization-server` | RFC 8414 | the endpoints below; `code_challenge_methods_supported: ["S256"]`; `grant_types_supported: ["authorization_code", "refresh_token"]`; `token_endpoint_auth_methods_supported: ["none"]`; `client_id_metadata_document_supported: true` |

`<origin>` comes from the request URL, the same way the rest of the app works
behind a proxy (see the note in `src/api/crossSite.ts`).

### 3.2 Clients

Every client is a **public client** (no client secret); PKCE protects the code.
Two ways to identify one, both supported:

- **Client ID metadata documents** (the current spec's preferred way): the
  `client_id` is an HTTPS URL, and EVBook fetches the JSON there for the name and
  redirect URIs. Fetched with a 3 s deadline (`src/core/deadline.ts`), at most
  5 KB, and cached in `oauth_clients` for a day.
- **Dynamic client registration** (RFC 7591), `POST /oauth/register`, for clients
  that still use it. Registration is open, as the spec expects. A registered
  client can't do anything without the owner's password and approval. It is
  rate-limited per IP with the login-throttle table, and clients never approved
  are pruned after 24 h by the existing cron.

Redirect URIs must be HTTPS, or `http://localhost` / `http://127.0.0.1` with
any port (native clients). They are matched exactly, except for the loopback
port.

### 3.3 Authorize and consent

`GET /oauth/authorize` is an SPA route (the Worker already serves `index.html`
for those). The page:

1. Calls `GET /api/v1/oauth/request?<the query>` (unauthenticated) to validate
   the request: known client, exact redirect URI, `response_type=code`, an S256
   `code_challenge`, and `resource` equal to `<origin>/mcp` (RFC 8707). A bad
   `client_id` or redirect URI shows an error on the page and **never redirects**.
   Other errors redirect back with `error=…`, as OAuth requires.
2. If there is no session, shows the existing sign-in form (`SignIn.tsx`). Same
   endpoint, same throttle, same cookie.
3. Shows the consent screen: client name, **the redirect host in large type**,
   whether the client is new or already approved, and what it will be able to
   read ("your cars, drives, charges, trips and places; not GPS tracks or
   documents"). Buttons: Allow / Deny.
4. Allow → `POST /api/v1/oauth/approve` (cookie-authenticated, so
   `rejectCrossSiteWrites` applies) returns the redirect URL with a one-time
   code and the `state`, and the page navigates to it.

Framing is already refused (`frame-ancestors 'none'`), so the consent screen
can't be clickjacked. The redirect host is shown because open registration lets
anyone make a real-looking EVBook consent link. That host is the one thing a
phishing client can't disguise.

### 3.4 Tokens

`POST /oauth/token`, form-encoded, CORS-enabled (browser-based clients call it).

- **`authorization_code`**: the code is single-use, expires after 60 s, and is
  checked against the client, the redirect URI, the PKCE verifier and the
  resource. Reusing a code revokes the grant it issued.
- **`refresh_token`**: rotates on every use. Presenting an already-used refresh
  token revokes the whole grant (reuse detection).
- **Lifetimes:** access token 1 h; refresh token 60 days, extended on use.
- **Format:** `evb_at_<32 random bytes, base64url>` / `evb_rt_<…>`. Opaque.
  Only SHA-256 hashes are stored, and a lookup is one indexed D1 read, the same
  cost as checking a JWT, and revocation takes effect at once.
- **Audience:** every token is bound to `<origin>/mcp`. `/mcp` refuses tokens
  for any other resource, and no token is accepted by `/api/v1/*`.
- **Password change revokes everything.** A grant stores a fingerprint of
  `APP_PASSWORD` keyed with `ENCRYPTION_KEY`, as the session cookie already does
  (`signSession` in `src/core/crypto.ts`). After a password change no old grant
  verifies, which is what an owner who thinks a password leaked expects.

### 3.5 Storage

Migration `0020_oauth.sql`:

```sql
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,          -- generated, or the metadata URL
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,         -- JSON array
  kind TEXT NOT NULL,                  -- 'registered' | 'metadata'
  fetched_at INTEGER,                  -- metadata documents only
  created_at INTEGER NOT NULL
);

CREATE TABLE oauth_grants (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  password_fp TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,                -- written at most once an hour
  revoked_at INTEGER
);

CREATE TABLE oauth_tokens (
  hash TEXT PRIMARY KEY,               -- SHA-256 of the token or code
  grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,                  -- 'code' | 'access' | 'refresh'
  expires_at INTEGER NOT NULL,
  used_at INTEGER,                     -- codes and refresh tokens
  challenge TEXT,                      -- codes only: PKCE S256 challenge
  redirect_uri TEXT                    -- codes only
);
```

The cron deletes expired tokens. Writes per day are a handful per connected
client (one refresh an hour while in use, plus `last_used_at`), far inside the
D1 budget in [architecture.md §3.6](../architecture.md#36-write-volume-budget).

### 3.6 Settings

A "Connected apps" card: each grant with the client name, redirect host, when it
was approved and when it was last used, and a Revoke button
(`DELETE /api/v1/oauth/grants/:id`). It also shows the `/mcp` URL to copy into a
client.

---

## 4. Tests

Vitest in workerd, like `src/api/*.workerd.test.ts`, plus one Node run of the
full flow:

- Flag off (the default): every new path answers 404, `/api/v1/session` says
  `mcp: false`, and an access token issued while it was on is refused.
- Discovery documents and the 401 `WWW-Authenticate` header.
- Authorize: unknown client and mismatched redirect never redirect; missing or
  `plain` PKCE refused; wrong `resource` refused.
- Token: code single-use, expired after 60 s, reuse revokes; wrong verifier;
  refresh rotation and reuse detection; password change revokes.
- `/mcp`: token for another resource refused; session cookie refused; foreign
  `Origin` refused; an access token on `/api/v1/drives` refused.
- Each tool against the demo seed, including the row limit and cursor. A spy
  actor asserts that only `car_status` reaches a DO.
- End to end: an MCP client from the SDK goes through discovery, registration,
  authorize (driven by Playwright in `e2e/`), token and `tools/call`.

Not verifiable in tests: how each real client (claude.ai, ChatGPT, Claude
Desktop, Claude Code, Cursor) handles the flow. Each needs a manual check against
a deployed instance, listed in the PR.

---

## 5. Delivery: one PR

Everything ships together, behind `MCP` (§0). The flag replaces staging the
work across PRs: the code is on `main` but nothing is reachable until an owner
turns it on, so there is no half-built auth path to avoid.

The PR contains:

1. **Dependency:** `@modelcontextprotocol/server` (v2, its only dependency is
   zod). Not the v1 `@modelcontextprotocol/sdk`.
2. **Flag:** the `MCP` var and its wiring (§0).
3. **Migration** `0020_oauth.sql` (§3.5).
4. **Server:** `src/api/mcp/` with the transport route (§2.1) and one file per
   tool group (§2.2).
5. **OAuth:** `src/api/oauth/` with discovery, registration and metadata
   documents, approve, token, and the bearer check (§3); the cron cleanup.
6. **SPA:** the authorize and consent page, the Connected apps card (§3.6).
7. **Docs:** `docs/mcp.md` (the user guide: turning on `MCP`, adding EVBook to
   each client), `docs/api.md`, and this file marked as built.
8. **Tests:** §4.

Suggested commit order inside the PR, so it can be reviewed in steps: flag and
dependency → server and tools (testable on the demo seed with `DEMO=true`) →
migration and OAuth → SPA → docs. The PR description lists the real clients
checked by hand and the ones that weren't.

---

## Open questions

- Flag or setting. `MCP` is a deploy-time var, which keeps the open
  registration endpoint absent unless the operator chose it. A Settings toggle
  would be easier for owners. A Cloudflare owner has to redeploy (or edit the var
  in the dashboard) to change a var. The var can come first and a toggle can be
  added later inside it.
- Scopes. One scope (`read`) is enough for read-only tools. Is it worth
  splitting out `location` (addresses, places) so an owner can connect an
  assistant that sees energy and cost but not where they go?
- Should the consent page let the owner pick which cars a client sees?
- A self-hoster on a `*.workers.dev` hostname or a LAN address: do the hosted
  connectors reach it? (They need a public HTTPS URL; a LAN-only Docker install
  works only with local clients like Claude Code.)
- MCP resources and prompts (for example a "monthly summary" prompt): later, if
  the tools prove useful.
