import type { MiddlewareHandler } from "hono";
import type { AppConfig } from "../platform/env";
import { isDemo } from "./demo";

/**
 * The `MCP` feature flag (docs/mcp.md). Off by default: every route the MCP
 * server and its OAuth add answers 404 until the owner sets `MCP=true`, as if
 * this version did not have them. Read here and nowhere else.
 */
export function isMcpEnabled(env: Pick<AppConfig, "MCP">): boolean {
  return env.MCP === "true";
}

/**
 * OAuth runs only where there is an owner to sign in. The demo has none (every
 * visitor is let in), so there `/mcp` is open and OAuth does not exist: an
 * approval there would be anybody's.
 */
export function isOAuthEnabled(env: Pick<AppConfig, "MCP" | "DEMO">): boolean {
  return isMcpEnabled(env) && !isDemo(env);
}

const notFound: MiddlewareHandler = async (c) => c.json({ error: "not_found" }, 404);

/** In front of `/mcp`: 404 unless the flag is on. */
export const requireMcp: MiddlewareHandler<{ Bindings: AppConfig }> = async (c, next) =>
  isMcpEnabled(c.env) ? next() : notFound(c, next);

/** In front of every OAuth route and document: 404 unless the flag is on and this is not the demo. */
export const requireOAuth: MiddlewareHandler<{ Bindings: AppConfig }> = async (c, next) =>
  isOAuthEnabled(c.env) ? next() : notFound(c, next);
