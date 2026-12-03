import { SELF, env } from "cloudflare:test";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { OAuthGrantDto, OAuthRequestDto, SessionInfo } from "@shared/api-types";
import { app } from "../app";
import { toAppEnv } from "../platform/cloudflare/env";
import { clearTables } from "../../test/db";
import { authed, getJson, login } from "../../test/http";
import {
  REDIRECT,
  approve,
  authorizeQuery,
  connectedClient,
  consent,
  decide,
  pkce,
  register,
  registeredClient,
  token,
  type Tokens,
} from "../../test/oauth";

/** OAuth 2.1 for the MCP server, through the real app (src/api/oauth.ts). */

beforeEach(() => clearTables("oauth_tokens", "oauth_grants", "oauth_clients"));

describe("discovery", () => {
  it("describes the MCP resource and this server", async () => {
    for (const path of ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]) {
      const res = await SELF.fetch(`https://x${path}`);
      expect(res.status, path).toBe(200);
      expect(res.headers.get("access-control-allow-origin")).toBe("*");
      expect(await res.json()).toMatchObject({ resource: "https://x/mcp", authorization_servers: ["https://x"] });
    }
    const meta = await (await SELF.fetch("https://x/.well-known/oauth-authorization-server")).json();
    expect(meta).toMatchObject({
      issuer: "https://x",
      authorization_endpoint: "https://x/oauth/authorize",
      token_endpoint: "https://x/oauth/token",
      registration_endpoint: "https://x/oauth/register",
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      client_id_metadata_document_supported: true,
    });
  });

  it("hands the consent page to the SPA", async () => {
    const asked: string[] = [];
    const assets = {
      fetch: async (request: Request) => {
        asked.push(new URL(request.url).pathname);
        return new Response("<!doctype html>", { headers: { "content-type": "text/html" } });
      },
    };
    const res = await app.fetch(new Request("https://x/oauth/authorize?client_id=x"), { ...toAppEnv(env), assets });
    expect(res.status).toBe(200);
    expect(asked).toEqual(["/oauth/authorize"]);
  });

  it("tells the SPA the feature is on", async () => {
    expect(((await (await SELF.fetch("https://x/api/v1/session")).json()) as SessionInfo).mcp).toBe(true);
  });
});

describe("registration", () => {
  it("registers a public client", async () => {
    const res = await register({ client_name: "Claude Code", redirect_uris: [REDIRECT] });
    expect(res.status).toBe(201);
    expect(await res.json()).toMatchObject({
      client_id: expect.stringMatching(/^evb_client_/),
      client_name: "Claude Code",
      token_endpoint_auth_method: "none",
    });
  });

  it("refuses a redirect off this machine over http", async () => {
    const res = await register({ redirect_uris: ["http://evil.example/cb"] });
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: "invalid_redirect_uri" });
  });

  it("stops open registration from filling the database", async () => {
    const now = Date.now();
    const rows = Array.from({ length: 50 }, (_, i) =>
      env.DB.prepare(
        "INSERT INTO oauth_clients (client_id, name, redirect_uris, kind, created_at) VALUES (?, 'x', '[]', 'registered', ?)",
      ).bind(`c${i}`, now),
    );
    await env.DB.batch(rows);
    const res = await register();
    expect(res.status).toBe(429);
  });
});

describe("authorization", () => {
  it("needs the owner's session", async () => {
    const clientId = await registeredClient();
    const { challenge } = await pkce();
    const query = new URLSearchParams(authorizeQuery(clientId, challenge));
    expect((await SELF.fetch(`https://x/api/v1/oauth/request?${query}`)).status).toBe(401);
  });

  it("shows who is asking and where the code goes", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const res = await consent(cookie, authorizeQuery(clientId, (await pkce()).challenge));
    expect(await res.json()).toEqual({
      kind: "consent",
      client: {
        name: "Test client",
        redirectHost: "127.0.0.1",
        redirectUri: REDIRECT,
        verifiedBy: null,
        connectedBefore: false,
      },
    } satisfies OAuthRequestDto);
  });

  it("never redirects for an unknown client or an unregistered redirect URI", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const { challenge } = await pkce();
    const unknown = await consent(cookie, authorizeQuery("evb_client_nope", challenge));
    expect(unknown.status).toBe(400);
    expect(await unknown.json()).toMatchObject({ error: "invalid_client" });
    const elsewhere = await consent(
      cookie,
      authorizeQuery(clientId, challenge, { redirect_uri: "https://evil.example/cb" }),
    );
    expect(elsewhere.status).toBe(400);
    expect(await elsewhere.json()).toMatchObject({ error: "invalid_redirect_uri" });
    const decided = await decide(
      cookie,
      authorizeQuery(clientId, challenge, { redirect_uri: "https://evil.example/cb" }),
      true,
    );
    expect(decided.status).toBe(400);
  });

  it("sends other mistakes back to the client", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const res = await consent(cookie, authorizeQuery(clientId, "x", { code_challenge_method: "plain" }));
    const body = (await res.json()) as OAuthRequestDto;
    expect(body.kind).toBe("redirect");
    const url = new URL((body as { redirect: string }).redirect);
    expect(url.origin + url.pathname).toBe(REDIRECT);
    expect(url.searchParams.get("error")).toBe("invalid_request");
    expect(url.searchParams.get("state")).toBe("st4te");
  });

  it("answers access_denied when the owner says no", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const res = await decide(cookie, authorizeQuery(clientId, (await pkce()).challenge), false);
    const url = new URL(((await res.json()) as { redirect: string }).redirect);
    expect(url.searchParams.get("error")).toBe("access_denied");
    expect(url.searchParams.get("code")).toBeNull();
  });

  it("refuses a decision a page on another site sent", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const res = await authed(cookie, "/api/v1/oauth/decision", {
      method: "POST",
      headers: { "sec-fetch-site": "cross-site" },
      body: JSON.stringify({ query: authorizeQuery(clientId, (await pkce()).challenge), allow: true }),
    });
    expect(res.status).toBe(403);
  });
});

describe("tokens", () => {
  it("trades a code once, for the client and verifier it was issued to", async () => {
    const clientId = await registeredClient();
    const cookie = await login();
    const { verifier, challenge } = await pkce();
    const code = await approve(cookie, clientId, challenge);
    const params = {
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: REDIRECT,
      client_id: clientId,
    };

    const first = await token(params);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    const tokens = (await first.json()) as Tokens;
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 3600 });
    expect(tokens.access_token).toMatch(/^evb_at_/);
    expect(tokens.refresh_token).toMatch(/^evb_rt_/);

    // Used again: refused, and what the first use issued is revoked with it.
    const again = await token(params);
    expect(again.status).toBe(400);
    expect(await again.json()).toMatchObject({ error: "invalid_grant" });
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(400);
  });

  it("refuses a wrong verifier, client or redirect URI", async () => {
    const clientId = await registeredClient();
    const other = await registeredClient();
    const cookie = await login();
    const changes: Record<string, string>[] = [
      { code_verifier: "w".repeat(43) },
      { client_id: other },
      { redirect_uri: "http://127.0.0.1/other" },
      { resource: "https://elsewhere.example/mcp" },
    ];
    for (const change of changes) {
      const { verifier, challenge } = await pkce();
      const code = await approve(cookie, clientId, challenge);
      const res = await token({
        grant_type: "authorization_code",
        code,
        code_verifier: verifier,
        redirect_uri: REDIRECT,
        client_id: clientId,
        ...change,
      });
      expect(res.status, JSON.stringify(change)).toBe(400);
    }
  });

  it("rotates refresh tokens and disconnects the app when an old one comes back", async () => {
    const { tokens } = await connectedClient();
    const rotated = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(rotated.status).toBe(200);
    const next = (await rotated.json()) as Tokens;
    expect(next.refresh_token).not.toBe(tokens.refresh_token);

    const replay = await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token });
    expect(replay.status).toBe(400);
    // The whole grant is gone: the newest token as well.
    expect((await token({ grant_type: "refresh_token", refresh_token: next.refresh_token })).status).toBe(400);
  });

  it("disconnects every app when the password changes", async () => {
    const { tokens } = await connectedClient();
    const changed = { ...toAppEnv(env), APP_PASSWORD: "a new password" };
    const res = await app.fetch(
      new Request("https://x/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: tokens.refresh_token }),
      }),
      changed,
    );
    expect(res.status).toBe(400);
    // And the old password does not bring it back.
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(400);
  });

  it("lets an app revoke itself", async () => {
    const { tokens } = await connectedClient();
    const res = await SELF.fetch("https://x/oauth/revoke", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token: tokens.access_token }),
    });
    expect(res.status).toBe(200);
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(400);
  });

  it("refuses other grant types", async () => {
    const res = await token({ grant_type: "client_credentials" });
    expect(await res.json()).toMatchObject({ error: "unsupported_grant_type" });
  });
});

describe("connected apps", () => {
  it("lists approved apps and revokes them", async () => {
    const { clientId, tokens, cookie } = await connectedClient();
    const listed = await getJson<OAuthGrantDto[]>(cookie, "/api/v1/oauth/grants");
    expect(listed).toEqual([
      {
        id: expect.any(Number),
        name: "Test client",
        redirectHost: "127.0.0.1",
        approvedAt: expect.any(Number),
        lastUsedAt: null,
      },
    ]);
    const shown = await consent(cookie, authorizeQuery(clientId, (await pkce()).challenge));
    expect(((await shown.json()) as { client: { connectedBefore: boolean } }).client.connectedBefore).toBe(true);

    expect((await authed(cookie, `/api/v1/oauth/grants/${listed[0]!.id}`, { method: "DELETE" })).status).toBe(204);
    expect(await getJson<OAuthGrantDto[]>(cookie, "/api/v1/oauth/grants")).toEqual([]);
    expect((await token({ grant_type: "refresh_token", refresh_token: tokens.refresh_token })).status).toBe(400);
  });
});

describe("client metadata documents", () => {
  const id = "https://app.example/oauth/client.json";

  it("reads the client from its URL, once a day", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      expect(String(input instanceof Request ? input.url : input)).toBe(id);
      return Response.json({ client_id: id, client_name: "Example App", redirect_uris: [REDIRECT] });
    });
    try {
      const cookie = await login();
      const { challenge } = await pkce();
      for (let i = 0; i < 2; i++) {
        const res = await consent(cookie, authorizeQuery(id, challenge));
        expect(await res.json()).toMatchObject({
          kind: "consent",
          client: { name: "Example App", verifiedBy: "app.example" },
        });
      }
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("refuses a document that names another client", async () => {
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(Response.json({ client_id: "https://evil.example/c", redirect_uris: [REDIRECT] }));
    try {
      const res = await consent(await login(), authorizeQuery(id, (await pkce()).challenge));
      expect(await res.json()).toMatchObject({ error: "invalid_client" });
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

describe("with MCP off", () => {
  const off = { ...toAppEnv(env), MCP: "" };
  const demo = { ...toAppEnv(env), DEMO: "true" };

  it("answers 404 everywhere OAuth lives", async () => {
    for (const [method, path] of [
      ["GET", "/.well-known/oauth-authorization-server"],
      ["GET", "/.well-known/oauth-protected-resource"],
      ["GET", "/oauth/authorize"],
      ["POST", "/oauth/register"],
      ["POST", "/oauth/token"],
      ["POST", "/oauth/revoke"],
      ["GET", "/api/v1/oauth/request"],
      ["GET", "/api/v1/oauth/grants"],
    ] as const) {
      const res = await app.fetch(new Request(`https://x${path}`, { method }), off);
      expect(res.status, path).toBe(404);
    }
  });

  it("does not tell the SPA it is on", async () => {
    const res = await app.fetch(new Request("https://x/api/v1/session"), off);
    expect(((await res.json()) as SessionInfo).mcp).toBeUndefined();
  });

  it("has no OAuth in the demo, where every visitor is signed in", async () => {
    const res = await app.fetch(new Request("https://x/oauth/register", { method: "POST" }), demo);
    expect(res.status).toBe(404);
    const grants = await app.fetch(new Request("https://x/api/v1/oauth/grants"), demo);
    expect(grants.status).toBe(404);
  });
});
