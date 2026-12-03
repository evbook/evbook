import { randomToken, sha256B64Url } from "./crypto";

/**
 * The protocol rules of EVBook's OAuth 2.1 authorization server, with no I/O:
 * what a redirect URI may be, how a PKCE verifier is checked, what a client's
 * metadata must say. src/api/oauth.ts applies them; docs/mcp.md explains the
 * flow. One owner, public clients only (no client secrets), PKCE S256 always.
 */

/** The one scope there is: read the logbook through the MCP tools. */
export const SCOPE = "read";

export const CODE_TTL_MS = 60_000;
export const ACCESS_TTL_MS = 60 * 60_000;
/** Extended on every refresh: a client in use stays connected, one left alone lapses. */
export const REFRESH_TTL_MS = 60 * 24 * 60 * 60_000;

/** Prefixes, so a leaked value says what it is (and secret scanners can match it). */
export const CODE_PREFIX = "evb_ac_";
export const ACCESS_PREFIX = "evb_at_";
export const REFRESH_PREFIX = "evb_rt_";

export function newSecret(prefix: string): string {
  return prefix + randomToken(32);
}

/** RFC 7636 §4.1: 43–128 characters from the unreserved set. */
export function isCodeVerifier(value: string): boolean {
  return /^[A-Za-z0-9._~-]{43,128}$/.test(value);
}

/** An S256 challenge is the base64url of a SHA-256: exactly 43 characters. */
export function isCodeChallenge(value: string): boolean {
  return /^[A-Za-z0-9_-]{43}$/.test(value);
}

export async function pkceMatches(verifier: string, challenge: string): Promise<boolean> {
  if (!isCodeVerifier(verifier)) return false;
  return (await sha256B64Url(verifier)) === challenge;
}

const LOOPBACK = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Schemes a redirect may never use, whatever the client says: each would run
 * or read something in the browser instead of handing the code to an app.
 */
const FORBIDDEN_SCHEMES = new Set(["javascript:", "data:", "vbscript:", "file:", "blob:", "about:", "filesystem:"]);

/**
 * Why `uri` cannot be a client's redirect URI, or null if it can: https; http
 * only to a loopback address (RFC 8252 §7.3, a native app listening locally);
 * or an app's own scheme (`cursor://…`, RFC 8252 §7.1). Never with a fragment,
 * where the code would be lost, nor with user info, which only ever serves to
 * make a URL look like another site's.
 */
export function redirectUriProblem(uri: string): string | null {
  let url: URL;
  try {
    url = new URL(uri);
  } catch {
    return "not an absolute URL";
  }
  if (url.hash !== "" || uri.includes("#")) return "has a fragment";
  if (url.username !== "" || url.password !== "") return "carries user info";
  if (FORBIDDEN_SCHEMES.has(url.protocol)) return `uses ${url.protocol}`;
  if (url.protocol === "https:") return null;
  if (url.protocol === "http:") return LOOPBACK.has(url.hostname) ? null : "is http to a host other than this machine";
  return /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) ? null : "has an unusable scheme";
}

/**
 * Whether `requested` is one of the client's registered redirect URIs. Exact
 * string match, except that a loopback http URI matches on any port: a native
 * app picks a free port each time it listens (RFC 8252 §7.3).
 */
export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (registered.includes(requested)) return true;
  if (redirectUriProblem(requested) !== null) return false;
  let want: URL;
  try {
    want = new URL(requested);
  } catch {
    return false;
  }
  if (want.protocol !== "http:" || !LOOPBACK.has(want.hostname)) return false;
  return registered.some((candidate) => {
    try {
      const have = new URL(candidate);
      return (
        have.protocol === "http:" &&
        have.hostname === want.hostname &&
        have.pathname === want.pathname &&
        have.search === want.search
      );
    } catch {
      return false;
    }
  });
}

/** The host a redirect sends the code to, as the consent page shows it: `claude.ai`, `cursor://`. */
export function redirectHost(uri: string): string {
  try {
    const url = new URL(uri);
    if (url.protocol === "https:" || url.protocol === "http:") return url.host;
    return `${url.protocol}//`;
  } catch {
    return uri;
  }
}

/**
 * Whether a client_id is the URL of a client ID metadata document (the MCP
 * spec's preferred way for a client to identify itself): https, with a path,
 * and nothing in it that would let two spellings name one document.
 */
export function isMetadataClientId(clientId: string): boolean {
  if (!clientId.startsWith("https://")) return false;
  let url: URL;
  try {
    url = new URL(clientId);
  } catch {
    return false;
  }
  return (
    url.href === clientId &&
    url.port === "" &&
    isPublicHostname(url.hostname) &&
    url.pathname !== "/" &&
    url.hash === "" &&
    url.username === "" &&
    url.password === "" &&
    !/\/\.\.?(\/|$)/.test(url.pathname)
  );
}

/**
 * A metadata document is fetched by this server, so its host must be a public
 * name on the default HTTPS port: no IP literal, no single-label or local-only
 * name. On Cloudflare a Worker cannot reach a private network anyway; on Node
 * this is a name-level check (it does not inspect DNS resolution), while the
 * fetch itself stays HTTPS-only, non-redirecting, size-capped and behind the
 * owner's session.
 */
function isPublicHostname(hostname: string): boolean {
  if (hostname.startsWith("[") || /^[\d.]+$/.test(hostname)) return false;
  if (!hostname.includes(".")) return false;
  return !/\.(local|localhost|internal|lan|home\.arpa|test|invalid)$/i.test(hostname);
}

export interface ClientDescription {
  name: string;
  redirectUris: string[];
}

export type Parsed<T> = { ok: true; value: T } | { ok: false; problem: string };

const MAX_NAME = 80;
const MAX_REDIRECTS = 10;

/** A client's own name for itself, made safe to show: one line, bounded; the host if it gave none. */
function displayName(raw: unknown, fallback: string): string {
  const name = typeof raw === "string" ? raw.replace(/\s+/g, " ").trim() : "";
  return (name || fallback).slice(0, MAX_NAME);
}

function redirectList(raw: unknown): Parsed<string[]> {
  if (!Array.isArray(raw) || raw.length === 0) return { ok: false, problem: "redirect_uris must be a non-empty list" };
  if (raw.length > MAX_REDIRECTS) return { ok: false, problem: `at most ${MAX_REDIRECTS} redirect_uris` };
  const uris: string[] = [];
  for (const entry of raw) {
    if (typeof entry !== "string" || entry.length > 2000)
      return { ok: false, problem: "a redirect URI is not a string" };
    const problem = redirectUriProblem(entry);
    if (problem) return { ok: false, problem: `redirect URI ${entry} ${problem}` };
    uris.push(entry);
  }
  return { ok: true, value: uris };
}

/**
 * Only public clients, which authenticate with PKCE alone, and only ones that
 * use the authorization code flow. A client may list grants this server does
 * not have (claude.ai's document lists the JWT bearer grant too): those are
 * simply never honoured, since the token endpoint refuses any other grant. A
 * client that cannot do the code flow at all would be expecting a server it is
 * not talking to.
 */
function publicClientProblem(body: Record<string, unknown>): string | null {
  const method = body.token_endpoint_auth_method;
  if (method !== undefined && method !== "none") return "only public clients (token_endpoint_auth_method none)";
  const grants = body.grant_types;
  if (grants !== undefined) {
    if (!Array.isArray(grants)) return "grant_types must be a list";
    if (!grants.includes("authorization_code")) return "the authorization_code grant is required";
  }
  const types = body.response_types;
  if (types !== undefined && (!Array.isArray(types) || !types.includes("code"))) {
    return "the code response type is required";
  }
  return null;
}

/** A dynamic registration request (RFC 7591 §2). */
export function parseRegistration(body: unknown): Parsed<ClientDescription> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, problem: "the body must be a JSON object" };
  }
  const fields = body as Record<string, unknown>;
  const problem = publicClientProblem(fields);
  if (problem) return { ok: false, problem };
  const uris = redirectList(fields.redirect_uris);
  if (!uris.ok) return uris;
  return {
    ok: true,
    value: { name: displayName(fields.client_name, redirectHost(uris.value[0]!)), redirectUris: uris.value },
  };
}

/** A client ID metadata document, fetched from `clientId` itself. It must name that URL as its client_id. */
export function parseClientMetadata(body: unknown, clientId: string): Parsed<ClientDescription> {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, problem: "the document is not a JSON object" };
  }
  const fields = body as Record<string, unknown>;
  if (fields.client_id !== clientId) return { ok: false, problem: "the document names another client_id" };
  const problem = publicClientProblem(fields);
  if (problem) return { ok: false, problem };
  const uris = redirectList(fields.redirect_uris);
  if (!uris.ok) return uris;
  return {
    ok: true,
    value: { name: displayName(fields.client_name, new URL(clientId).host), redirectUris: uris.value },
  };
}

/** The parameters of an authorization request, before the client is looked up. */
export interface AuthorizationRequest {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  state: string | null;
  resource: string | null;
}

/**
 * What `GET /oauth/authorize` was asked, checked as far as it can be without
 * the client: the errors here are all ones the client should hear about at its
 * redirect URI (RFC 6749 §4.1.2.1), which the caller can do only once the
 * client and URI are known good.
 */
export function parseAuthorizationRequest(
  query: Record<string, string | undefined>,
  resource: string,
):
  | { ok: true; request: AuthorizationRequest }
  | { ok: false; error: string; description: string; partial: Partial<AuthorizationRequest> } {
  const clientId = query.client_id ?? "";
  const redirectUri = query.redirect_uri ?? "";
  const state = query.state ?? null;
  const partial = { clientId, redirectUri, state };
  const fail = (error: string, description: string) => ({ ok: false as const, error, description, partial });
  if (!clientId || !redirectUri) return fail("invalid_request", "client_id and redirect_uri are required");
  if (query.response_type !== "code") return fail("unsupported_response_type", "only response_type=code");
  const challenge = query.code_challenge ?? "";
  if (query.code_challenge_method !== "S256" || !isCodeChallenge(challenge)) {
    return fail("invalid_request", "PKCE with code_challenge_method=S256 is required");
  }
  const asked = query.resource;
  if (asked !== undefined && !sameResource(asked, resource)) {
    return fail("invalid_target", `this server only issues tokens for ${resource}`);
  }
  return { ok: true, request: { clientId, redirectUri, codeChallenge: challenge, state, resource: asked ?? null } };
}

/** RFC 8707 resource indicators, compared without a trailing slash. */
export function sameResource(a: string, b: string): boolean {
  return a.replace(/\/$/, "") === b.replace(/\/$/, "");
}

/** The redirect back to the client: `code` or `error`, with the `state` it sent, and `iss` (RFC 9207). */
export function redirectWith(redirectUri: string, params: Record<string, string | null | undefined>): string {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params))
    if (value !== null && value !== undefined) url.searchParams.set(key, value);
  return url.href;
}
