# MCP: ask an AI assistant about your car

EVBook can let an AI assistant (Claude, ChatGPT, Cursor, or any other client
that speaks the [Model Context Protocol](https://modelcontextprotocol.io)) read
your logbook, so you can ask it things like "what did charging cost last
month?", "what was my longest trip this summer?" or "is the car plugged in?".

The assistant connects to `https://<your EVBook>/mcp`. The first time, it sends
you to EVBook to sign in with your app password and approve it. It can only
read, and it never sees your GPS tracks, coordinates or documents.

It is **off by default**. The design and the reasons behind it are in
[proposals/mcp.md](./proposals/mcp.md).

## Turning it on

Set `MCP=true`:

- **Cloudflare:** add `MCP` = `true` as a variable on the Worker (dashboard →
  Workers → evbook → Settings → Variables), or set it in `wrangler.jsonc` in
  your fork and deploy.
- **Node / Docker:** add `MCP=true` to `.env` and restart. Behind a reverse
  proxy that terminates HTTPS, also set `TRUST_PROXY=true`, so EVBook knows the
  client reached it over `https` ([vps.md](./vps.md)). Without it, it would
  name itself `http://…` to the assistant, and most assistants refuse that.

Then **Settings → Connected apps** shows the URL to give an assistant.

The hosted assistants (claude.ai, ChatGPT, the mobile apps) reach your EVBook
from the internet, so it needs a public HTTPS address. An instance that is only
reachable on your home network works with assistants that run on the same
network, such as Claude Code or Cursor on your computer.

## Connecting an assistant

Each one asks for the same URL, `https://<your EVBook>/mcp`:

- **Claude (claude.ai, desktop, mobile):** Settings → Connectors → Add custom
  connector.
- **Claude Code:**

  ```bash
  claude mcp add --transport http evbook https://<your EVBook>/mcp
  ```

  then `/mcp` in Claude Code to sign in.
- **ChatGPT:** add it as a connector (it needs developer mode for custom
  connectors).
- **Cursor and others:** add a remote (Streamable HTTP) MCP server with that
  URL.

A browser tab opens on EVBook. Sign in if you are not already, check the page,
and press **Allow**.

### What the approval page shows

The name on the page is the app's own word: anyone can register an app called
"Claude". So the page shows, in large type, **where the approval is sent**,
for example `claude.ai`, or `localhost` for an app on your own computer. If that
is not the app you just started connecting, or you did not start connecting
anything, press **Deny**. An app whose name is vouched for by a published
metadata document says which site published it.

## What an assistant can read

| Tool | What it answers |
|---|---|
| `get_preferences` | Your currency, time zone and units |
| `list_cars` | Your cars (no VIN) |
| `get_car_status` | One car's current state: battery, range, charging, locks, climate, tyres, updates. No location |
| `list_drives`, `get_drive` | Drives with distance, energy, consumption and start and end places, filtered and paged |
| `list_charges`, `get_charge` | Charging sessions with energy, cost, power and place |
| `get_period_stats` | Totals per day, week, month or year |
| `get_charging_stats`, `get_driving_stats`, `get_efficiency_stats` | Aggregates over a time window |
| `list_trips` | Drives grouped into journeys, with stops |
| `list_places`, `get_place_stats` | Your named places and where the car goes most |

Places are always names or addresses; coordinates, GPS tracks and raw charging
samples are removed from every answer. Answers are in metric units with UTC
times, and the assistant is told your units and time zone to reply in.

Nothing can be changed through MCP, and no tool talks to the car:
`get_car_status` reads what EVBook's logger last saw.

## Disconnecting

- **One app:** Settings → Connected apps → **Disconnect**. It is cut off at
  once and has to be approved again to come back.
- **Every app:** change `APP_PASSWORD`. Every connection was approved under the
  old password and stops working, the same way every browser is signed out.
- **The whole feature:** remove `MCP` (or set it to anything but `true`). Every
  MCP and OAuth address then answers 404. Connected apps are kept and work
  again if you turn it back on, unless the password changed in between.

An app that is not used for 60 days is disconnected by itself.

## The demo

On a demo instance (`DEMO=true`) with `MCP=true`, `/mcp` needs no sign-in and
serves the demo's made-up data, so anyone can try it. The OAuth pages do not
exist there.

## How it works

For people running or changing EVBook. The code is in `src/api/mcp.ts`
(server), `src/api/mcpTools.ts` (tools), `src/api/oauth.ts` (OAuth routes),
`src/core/oauth.ts` (protocol rules) and `src/db/oauth.ts` (storage).

- **Server.** Stateless Streamable HTTP on the official TypeScript SDK (v2):
  every `POST /mcp` builds a fresh server and answers JSON. There are no
  sessions and no Durable Object, and a tool call costs one Worker request plus
  the D1 reads of the API route it uses. `GET /mcp` answers 405.
- **Tools read the API.** Each tool makes an in-process `GET` to the existing
  `/api/v1` route, so filters, units, demo handling and the data shapes are the
  API's own ([api.md](./api.md)). Those internal requests are let through the
  session guard by object identity, which nothing from the network can forge.
  Only `get_car_status` reaches a car's Durable Object.
- **OAuth 2.1.** EVBook is its own authorization server. Discovery is
  [RFC 9728](https://www.rfc-editor.org/rfc/rfc9728) and
  [RFC 8414](https://www.rfc-editor.org/rfc/rfc8414); apps register with
  [RFC 7591](https://www.rfc-editor.org/rfc/rfc7591) or identify themselves by
  a client ID metadata document. All clients are public: PKCE S256 is required
  and there are no client secrets. Codes live 60 seconds and are single-use.
  Access tokens live an hour; refresh tokens rotate on every use, and using an
  old one again disconnects the app. Tokens are opaque and stored only as
  SHA-256 hashes. Each approval records a fingerprint of the password, which is
  why changing it disconnects everything.
- **Separation.** `/mcp` accepts only access tokens, never the session cookie,
  and `/api/v1` never accepts an access token. The approval itself is a
  same-origin `POST` with the session cookie, and the page cannot be framed.
- **Limits.** Open registration is capped at 50 unapproved apps an hour, and
  apps nobody approved are deleted after a day by the ten-minute sweep, which
  also removes expired tokens.
