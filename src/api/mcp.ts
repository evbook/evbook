import { Hono, type Context } from "hono";
import {
  McpServer,
  WebStandardStreamableHTTPServerTransport,
  createMcpHandler,
  isLegacyRequest,
} from "@modelcontextprotocol/server";
import { APP_VERSION } from "@shared/version";
import type { AppEnv } from "../platform/env";
import { isDemo } from "./demo";
import { TOOLS, scrub, type ToolDefinition } from "./mcpTools";
import { mcpUnauthorized } from "./oauth";

/**
 * The MCP server at `/mcp` (docs/mcp.md): stateless Streamable HTTP, one fresh
 * server per request, read-only tools. Behind `requireMcp` (src/app.ts), so it
 * exists only while the `mcp` setting is on; signed in with OAuth (src/api/oauth.ts), except
 * on the demo, which has nothing private to protect.
 */

/** How src/app.ts hands requests to the app itself: tools read through its own `/api/v1` routes. */
export type Dispatch = (request: Request, env: AppEnv) => Promise<Response>;

/**
 * Requests a tool made, in-process. The `/api/v1` guard lets exactly these
 * through without a session: an object in this set can only have been created
 * here, so nothing that arrives over the network can claim to be one.
 */
const internalRequests = new WeakSet<Request>();

export function isInternalRequest(request: Request): boolean {
  return internalRequests.has(request);
}

const INSTRUCTIONS =
  "EVBook is the owner's electric-car logbook: drives, charging sessions, trips and statistics recorded from their " +
  "cars. Everything is read-only. Call get_preferences first for the owner's currency, time zone and units, and " +
  "list_cars for car ids. Answers are in metric units (km, kWh, °C, bar), times are UTC ISO 8601, and money is in " +
  "cents of the owner's currency; convert to the owner's units and time zone when you reply. Places are names, " +
  "never coordinates.";

/** One tool call: the API route it reads, as JSON text, or the route's error as a tool error. */
async function callTool(
  dispatch: Dispatch,
  env: AppEnv,
  definition: ToolDefinition,
  input: unknown,
): Promise<{ content: { type: "text"; text: string }[]; isError?: boolean }> {
  const { path, query } = definition.request(definition.input.parse(input));
  const url = new URL(`/api/v1${path}`, "https://evbook.internal");
  for (const [key, value] of Object.entries(query ?? {}))
    if (value !== undefined) url.searchParams.set(key, String(value));
  const request = new Request(url, { headers: { accept: "application/json" } });
  internalRequests.add(request);
  const response = await dispatch(request, env);
  const body: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const message =
      typeof body === "object" && body !== null && "message" in body && typeof body.message === "string"
        ? body.message
        : response.status === 404
          ? "Not found: there is no such item, or nothing recorded for it yet (a car whose logger has not read it since EVBook started has no current state)."
          : `EVBook answered ${response.status}.`;
    return { content: [{ type: "text", text: message }], isError: true };
  }
  return { content: [{ type: "text", text: JSON.stringify(scrub(body)) }] };
}

function buildServer(dispatch: Dispatch, env: AppEnv): McpServer {
  const server = new McpServer(
    { name: "evbook", title: "EVBook", version: APP_VERSION },
    { instructions: INSTRUCTIONS },
  );
  for (const definition of TOOLS) {
    server.registerTool(
      definition.name,
      {
        title: definition.title,
        description: definition.description,
        inputSchema: definition.input,
        annotations: { title: definition.title, readOnlyHint: true, destructiveHint: false, openWorldHint: false },
      },
      (input: unknown) => callTool(dispatch, env, definition, input),
    );
  }
  return server;
}

export function mcpRoutes(dispatch: Dispatch) {
  const handle = async (c: Context<{ Bindings: AppEnv }>) => {
    if (!isDemo(c.env)) {
      const refused = await mcpUnauthorized(c);
      if (refused) return refused;
    }
    // Per request: the server holds nothing between calls, and `env` is this
    // request's. 2025-era clients (all of them, today) get the stateless
    // streamable transport, answering plain JSON rather than a one-event
    // stream; the 2026 revision goes to the SDK's per-request handler.
    const server = () => buildServer(dispatch, c.env);
    if (await isLegacyRequest(c.req.raw)) {
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
      });
      const instance = server();
      await instance.connect(transport);
      try {
        return await transport.handleRequest(c.req.raw);
      } finally {
        await instance.close();
      }
    }
    const handler = createMcpHandler(server, {
      legacy: "reject",
      responseMode: "json",
      onerror: (error) => console.warn("[mcp]", error.message),
    });
    try {
      return await handler.fetch(c.req.raw);
    } finally {
      await handler.close();
    }
  };
  return new Hono<{ Bindings: AppEnv }>().all("/mcp", handle).all("/mcp/", handle);
}
