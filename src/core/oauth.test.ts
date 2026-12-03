import { describe, expect, it } from "bun:test";
import { sha256B64Url } from "./crypto";
import {
  isMetadataClientId,
  parseAuthorizationRequest,
  parseClientMetadata,
  parseRegistration,
  pkceMatches,
  redirectHost,
  redirectMatches,
  redirectUriProblem,
  redirectWith,
} from "./oauth";

const RESOURCE = "https://evbook.example/mcp";

describe("redirect URIs", () => {
  it("accepts https, loopback http and an app's own scheme", () => {
    for (const uri of [
      "https://claude.ai/api/mcp/auth_callback",
      "http://localhost:6274/oauth/callback",
      "http://127.0.0.1/callback",
      "http://[::1]:33418/",
      "cursor://anysphere.cursor-mcp/oauth/callback",
    ]) {
      expect(redirectUriProblem(uri), uri).toBeNull();
    }
  });

  it("refuses what would leak the code or run in the page", () => {
    for (const uri of [
      "http://evil.example/callback",
      "https://claude.ai/callback#frag",
      "https://user:pass@claude.ai/callback",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "/relative",
      "not a url",
    ]) {
      expect(redirectUriProblem(uri), uri).not.toBeNull();
    }
  });

  it("matches exactly, except for a loopback port", () => {
    const registered = ["https://claude.ai/cb", "http://127.0.0.1/cb"];
    expect(redirectMatches(registered, "https://claude.ai/cb")).toBe(true);
    expect(redirectMatches(registered, "https://claude.ai/cb/")).toBe(false);
    expect(redirectMatches(registered, "https://claude.ai/cb?x=1")).toBe(false);
    expect(redirectMatches(registered, "http://127.0.0.1:54321/cb")).toBe(true);
    expect(redirectMatches(registered, "http://127.0.0.1:54321/cb#frag")).toBe(false);
    expect(redirectMatches(registered, "http://user@127.0.0.1:54321/cb")).toBe(false);
    expect(redirectMatches(registered, "http://127.0.0.1:54321/other")).toBe(false);
    expect(redirectMatches(registered, "http://localhost:54321/cb")).toBe(false);
  });

  it("names the host the consent page shows", () => {
    expect(redirectHost("https://claude.ai/api/mcp/auth_callback")).toBe("claude.ai");
    expect(redirectHost("http://localhost:6274/cb")).toBe("localhost:6274");
    expect(redirectHost("cursor://anysphere.cursor-mcp/cb")).toBe("cursor://");
  });

  it("sends the code back with the state and issuer, keeping the URI's own query", () => {
    const url = new URL(
      redirectWith("https://app.example/cb?x=1", { code: "c", state: "s", iss: "https://e", skip: null }),
    );
    expect(Object.fromEntries(url.searchParams)).toEqual({ x: "1", code: "c", state: "s", iss: "https://e" });
  });
});

describe("PKCE", () => {
  const verifier = "a".repeat(43);

  it("accepts the verifier whose S256 is the challenge", async () => {
    expect(await pkceMatches(verifier, await sha256B64Url(verifier))).toBe(true);
  });

  it("refuses a wrong or malformed verifier", async () => {
    const challenge = await sha256B64Url(verifier);
    expect(await pkceMatches("b".repeat(43), challenge)).toBe(false);
    expect(await pkceMatches("short", await sha256B64Url("short"))).toBe(false);
  });
});

describe("authorization requests", () => {
  const good = {
    response_type: "code",
    client_id: "evb_client_1",
    redirect_uri: "https://claude.ai/cb",
    code_challenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    code_challenge_method: "S256",
    state: "xyz",
  };

  it("reads a complete request", () => {
    const parsed = parseAuthorizationRequest({ ...good, resource: `${RESOURCE}/` }, RESOURCE);
    expect(parsed).toMatchObject({ ok: true, request: { clientId: "evb_client_1", state: "xyz" } });
  });

  it("requires PKCE S256", () => {
    for (const change of [
      { code_challenge_method: "plain" },
      { code_challenge_method: undefined },
      { code_challenge: "x" },
    ]) {
      expect(parseAuthorizationRequest({ ...good, ...change }, RESOURCE)).toMatchObject({
        ok: false,
        error: "invalid_request",
      });
    }
  });

  it("refuses tokens for another resource", () => {
    expect(parseAuthorizationRequest({ ...good, resource: "https://other.example/mcp" }, RESOURCE)).toMatchObject({
      ok: false,
      error: "invalid_target",
    });
  });

  it("refuses another response type", () => {
    expect(parseAuthorizationRequest({ ...good, response_type: "token" }, RESOURCE)).toMatchObject({
      ok: false,
      error: "unsupported_response_type",
    });
  });
});

describe("clients", () => {
  it("registers a public client with a bounded, one-line name", () => {
    const parsed = parseRegistration({ client_name: "  Claude\n\tCode  ", redirect_uris: ["http://localhost:1/cb"] });
    expect(parsed).toEqual({ ok: true, value: { name: "Claude Code", redirectUris: ["http://localhost:1/cb"] } });
    const long = parseRegistration({ client_name: "x".repeat(500), redirect_uris: ["https://a.example/cb"] });
    expect(long.ok && long.value.name.length).toBe(80);
  });

  it("names a nameless client after its redirect host", () => {
    expect(parseRegistration({ redirect_uris: ["https://a.example/cb"] })).toMatchObject({
      value: { name: "a.example" },
    });
  });

  it("refuses confidential clients, other grants and bad redirects", () => {
    for (const body of [
      { redirect_uris: ["https://a.example/cb"], token_endpoint_auth_method: "client_secret_basic" },
      { redirect_uris: ["https://a.example/cb"], grant_types: ["client_credentials"] },
      { redirect_uris: ["https://a.example/cb"], grant_types: "authorization_code" },
      { redirect_uris: ["https://a.example/cb"], response_types: ["token"] },
      { redirect_uris: [] },
      { redirect_uris: ["http://a.example/cb"] },
      null,
      [],
    ]) {
      expect(parseRegistration(body).ok, JSON.stringify(body)).toBe(false);
    }
  });

  it("takes claude.ai's document, which lists a grant this server does not have", () => {
    // As served by https://claude.ai/oauth/mcp-oauth-client-metadata on 2026-12-03.
    const id = "https://claude.ai/oauth/mcp-oauth-client-metadata";
    const doc = {
      client_id: id,
      client_name: "Claude",
      client_uri: "https://claude.ai",
      redirect_uris: ["https://claude.ai/api/mcp/auth_callback"],
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    expect(parseClientMetadata(doc, id)).toEqual({
      ok: true,
      value: { name: "Claude", redirectUris: ["https://claude.ai/api/mcp/auth_callback"] },
    });
  });

  it("takes Kiro's document, whose loopback redirects carry no port", () => {
    // As served by https://kiro.dev/oauth/client-metadata.json on 2026-12-03.
    const id = "https://kiro.dev/oauth/client-metadata.json";
    const doc = {
      client_id: id,
      client_name: "Kiro",
      client_uri: "https://kiro.dev",
      redirect_uris: [
        "http://localhost/oauth/callback",
        "http://127.0.0.1/oauth/callback",
        "http://localhost/kiro-mcp/oauth/callback",
        "http://127.0.0.1/kiro-mcp/oauth/callback",
      ],
      grant_types: ["authorization_code", "refresh_token", "urn:ietf:params:oauth:grant-type:jwt-bearer"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
    const parsed = parseClientMetadata(doc, id);
    expect(parsed.ok).toBe(true);
    expect(parsed.ok && redirectMatches(parsed.value.redirectUris, "http://localhost:56732/oauth/callback")).toBe(true);
  });

  it("takes Codex's document", () => {
    // As served by https://chatgpt.com/oauth/codex/client.json on 2026-12-03.
    const id = "https://chatgpt.com/oauth/codex/client.json";
    const doc = {
      client_id: id,
      client_uri: "https://chatgpt.com/codex",
      application_type: "native",
      redirect_uris: ["http://127.0.0.1/callback", "http://localhost/callback"],
      token_endpoint_auth_method: "none",
      token_endpoint_auth_methods_supported: ["none"],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Codex",
      logo_uri: "https://persistent.oaistatic.com/sonic/misc/openai-logo.png",
    };
    const parsed = parseClientMetadata(doc, id);
    expect(parsed.ok && parsed.value.name).toBe("Codex");
    expect(parsed.ok && redirectMatches(parsed.value.redirectUris, "http://127.0.0.1:59137/callback")).toBe(true);
  });

  it("takes a metadata document only for its own URL", () => {
    const id = "https://claude.ai/oauth/mcp-client-metadata";
    const doc = { client_id: id, client_name: "Claude", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] };
    expect(parseClientMetadata(doc, id)).toMatchObject({ ok: true, value: { name: "Claude" } });
    expect(parseClientMetadata({ ...doc, client_id: "https://evil.example/m" }, id).ok).toBe(false);
  });

  it("fetches metadata only from a public https URL with a path", () => {
    expect(isMetadataClientId("https://claude.ai/oauth/mcp-client-metadata")).toBe(true);
    for (const id of [
      "evb_client_abc",
      "http://claude.ai/meta",
      "https://claude.ai/",
      "https://claude.ai/meta#x",
      "https://127.0.0.1/meta",
      "https://[::1]/meta",
      "https://intranet/meta",
      "https://printer.local/meta",
      "https://claude.ai/a/../meta",
      "https://CLAUDE.ai/meta",
      "https://claude.ai:8443/meta",
    ]) {
      expect(isMetadataClientId(id), id).toBe(false);
    }
  });
});
