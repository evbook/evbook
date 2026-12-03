import { SELF } from "cloudflare:test";
import { expect } from "vitest";
import type { OAuthRequestDto } from "@shared/api-types";
import { randomToken, sha256B64Url } from "../src/core/crypto";
import { authed, login } from "./http";

/**
 * An MCP client's side of the OAuth flow (src/api/oauth.ts), for the specs that
 * need a signed-in app: register, have the owner approve, trade the code for
 * tokens. Each step is exported on its own for the specs that test it.
 */

export const REDIRECT = "http://127.0.0.1/callback";

export async function register(body: object = { client_name: "Test client", redirect_uris: [REDIRECT] }) {
  return SELF.fetch("https://x/oauth/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

export async function registeredClient(): Promise<string> {
  const res = await register();
  expect(res.status).toBe(201);
  return ((await res.json()) as { client_id: string }).client_id;
}

export interface Pkce {
  verifier: string;
  challenge: string;
}

export async function pkce(): Promise<Pkce> {
  const verifier = randomToken(32);
  return { verifier, challenge: await sha256B64Url(verifier) };
}

export function authorizeQuery(clientId: string, challenge: string, extra: Record<string, string> = {}) {
  return {
    response_type: "code",
    client_id: clientId,
    redirect_uri: REDIRECT,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state: "st4te",
    resource: "https://x/mcp",
    ...extra,
  };
}

export async function consent(cookie: string, query: Record<string, string>) {
  return authed(cookie, `/api/v1/oauth/request?${new URLSearchParams(query)}`);
}

export async function decide(cookie: string, query: Record<string, string>, allow: boolean) {
  return authed(cookie, "/api/v1/oauth/decision", { method: "POST", body: JSON.stringify({ query, allow }) });
}

export function token(params: Record<string, string>) {
  return SELF.fetch("https://x/oauth/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(params),
  });
}

export interface Tokens {
  access_token: string;
  refresh_token: string;
  expires_in: number;
  token_type: string;
}

/** The owner approves `clientId`; answers the code from the redirect. */
export async function approve(cookie: string, clientId: string, challenge: string): Promise<string> {
  const query = authorizeQuery(clientId, challenge);
  const shown = await consent(cookie, query);
  expect(shown.status).toBe(200);
  expect(((await shown.json()) as OAuthRequestDto).kind).toBe("consent");
  const res = await decide(cookie, query, true);
  expect(res.status).toBe(200);
  const redirect = new URL(((await res.json()) as { redirect: string }).redirect);
  expect(redirect.searchParams.get("state")).toBe("st4te");
  expect(redirect.searchParams.get("iss")).toBe("https://x");
  return redirect.searchParams.get("code")!;
}

/** The whole flow: a registered client, approved, holding fresh tokens. */
export async function connectedClient(): Promise<{ clientId: string; tokens: Tokens; cookie: string }> {
  const clientId = await registeredClient();
  const cookie = await login();
  const { verifier, challenge } = await pkce();
  const code = await approve(cookie, clientId, challenge);
  const res = await token({
    grant_type: "authorization_code",
    code,
    code_verifier: verifier,
    redirect_uri: REDIRECT,
    client_id: clientId,
    resource: "https://x/mcp",
  });
  expect(res.status).toBe(200);
  return { clientId, tokens: (await res.json()) as Tokens, cookie };
}
