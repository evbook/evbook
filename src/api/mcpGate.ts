import type { MiddlewareHandler } from "hono";
import type { AppEnv } from "../platform/env";
import { isDemo } from "./demo";

type GateEnv = Pick<AppEnv, "DB" | "DEMO">;

/**
 * The MCP switch (docs/mcp.md): the owner's `mcp` setting, flipped in Settings →
 * Features. Off by default: every route the MCP server and its OAuth add
 * answers 404 until the owner turns it on, as if this version did not have
 * them. Read here and in the settings API, nowhere else.
 */
export async function isMcpEnabled(env: Pick<AppEnv, "DB">): Promise<boolean> {
  const row = await env.DB.prepare("SELECT mcp_enabled FROM settings WHERE id = 1").first<{ mcp_enabled: number }>();
  return row?.mcp_enabled === 1;
}

/**
 * OAuth runs only where there is an owner to sign in. The demo has none (every
 * visitor is let in), so there `/mcp` is open and OAuth does not exist: an
 * approval there would be anybody's.
 */
export async function isOAuthEnabled(env: GateEnv): Promise<boolean> {
  return !isDemo(env) && (await isMcpEnabled(env));
}

const notFound: MiddlewareHandler = async (c) => c.json({ error: "not_found" }, 404);

/** In front of `/mcp`: 404 unless the switch is on. */
export const requireMcp: MiddlewareHandler<{ Bindings: AppEnv }> = async (c, next) =>
  (await isMcpEnabled(c.env)) ? next() : notFound(c, next);

/** In front of every OAuth route and document: 404 unless the switch is on and this is not the demo. */
export const requireOAuth: MiddlewareHandler<{ Bindings: AppEnv }> = async (c, next) =>
  (await isOAuthEnabled(c.env)) ? next() : notFound(c, next);
