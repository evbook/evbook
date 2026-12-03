import { Hono, type Context } from "hono";
import type { OAuthRequestDto } from "@shared/api-types";
import {
  ACCESS_PREFIX,
  ACCESS_TTL_MS,
  CODE_PREFIX,
  REFRESH_PREFIX,
  REFRESH_TTL_MS,
  SCOPE,
  isMetadataClientId,
  newSecret,
  parseAuthorizationRequest,
  parseClientMetadata,
  parseRegistration,
  pkceMatches,
  redirectHost,
  redirectMatches,
  redirectWith,
  sameResource,
  type AuthorizationRequest,
} from "../core/oauth";
import { passwordFingerprint, sha256Hex } from "../core/crypto";
import {
  createGrant,
  findAccessToken,
  getClient,
  grantOfToken,
  hasActiveGrant,
  issueTokens,
  listGrants,
  recentUnapprovedClients,
  registerClient,
  revokeGrant,
  saveMetadataClient,
  spendToken,
  touchGrant,
  type StoredClient,
} from "../db/oauth";
import type { AppEnv } from "../platform/env";
import { jsonObject } from "./jsonBody";
import { routeId } from "./query";

/**
 * EVBook's OAuth 2.1 authorization server, for the MCP server (src/api/mcp.ts).
 * One owner, one password: "signing in" is the app's own sign-in, and the
 * consent page (app/pages/OAuthAuthorize.tsx) is what makes it a grant. The
 * rules are in src/core/oauth.ts, the storage in src/db/oauth.ts, and the
 * whole flow in docs/mcp.md. Every route here sits behind `requireOAuth`
 * (src/app.ts), so with the `mcp` setting off none of them exists.
 */

type Ctx = Context<{ Bindings: AppEnv }>;

/** Open registration's cap: unapproved clients per hour, so it cannot be used to fill the database. */
const MAX_UNAPPROVED_PER_HOUR = 50;
/** A metadata document is read again after a day; a stale copy is used if the host is down. */
const METADATA_MAX_AGE_MS = 24 * 60 * 60_000;
const METADATA_MAX_BYTES = 5_000;

const issuerOf = (c: Ctx) => c.env.publicOrigin(c.req.raw);
export const resourceOf = (c: Ctx) => `${issuerOf(c)}/mcp`;
export const resourceMetadataUrl = (c: Ctx) =>
  `${issuerOf(c)}/.well-known/oauth-protected-resource/mcp`;

/**
 * The password fingerprint a grant must match (core/crypto.ts), memoized for
 * the one pair of secrets an instance has: HKDF on every tool call would be
 * work for nothing.
 */
let fingerprintMemo: { key: string; value: Promise<string> } | null = null;
export function currentFingerprint(
  env: Pick<AppEnv, "ENCRYPTION_KEY" | "APP_PASSWORD">,
): Promise<string> {
  const key = `${env.ENCRYPTION_KEY}\u0000${env.APP_PASSWORD}`;
  if (fingerprintMemo?.key !== key)
    fingerprintMemo = {
      key,
      value: passwordFingerprint(env.ENCRYPTION_KEY, env.APP_PASSWORD),
    };
  return fingerprintMemo.value;
}

/** An OAuth error answer (RFC 6749 §5.2), never cached. */
function oauthError(
  c: Ctx,
  error: string,
  description: string,
  status: 400 | 401 | 429 = 400,
) {
  c.header("Cache-Control", "no-store");
  return c.json({ error, error_description: description }, status);
}

/** Form-encoded, as the spec says; JSON accepted too, since some clients send it. */
async function formParams(c: Ctx): Promise<Record<string, string>> {
  const type = c.req.header("content-type") ?? "";
  if (type.includes("application/json")) {
    const body = await jsonObject(c.req);
    return Object.fromEntries(
      Object.entries(body ?? {}).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
  }
  const body = await c.req.parseBody().catch(() => ({}));
  return Object.fromEntries(
    Object.entries(body).filter(
      (e): e is [string, string] => typeof e[1] === "string",
    ),
  );
}

/** Reads a response body up to `maxBytes`, stopping early so a remote host cannot exhaust memory. */
async function readLimitedText(
  res: Response,
  maxBytes: number,
): Promise<string | null> {
  const lengthHeader = res.headers.get("content-length");
  if (lengthHeader !== null && Number(lengthHeader) > maxBytes) {
    await res.body?.cancel().catch(() => {});
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

/**
 * The client a request names. A metadata-document client is read from its URL
 * (at most daily); a registered one only from the database. Null when there is
 * no such client.
 */
async function resolveClient(
  env: AppEnv,
  clientId: string,
  now: number,
): Promise<StoredClient | null> {
  const stored = await getClient(env.DB, clientId);
  if (!isMetadataClientId(clientId))
    return stored?.kind === "registered" ? stored : null;
  if (stored?.fetchedAt && now - stored.fetchedAt < METADATA_MAX_AGE_MS)
    return stored;
  const host = new URL(clientId).host;
  try {
    // A redirect is refused, not followed: the document must be at the URL the
    // client named. "manual" rather than "error", which Workers rejects
    // outright (it threw here, so every metadata client looked unregistered).
    const res = await fetch(clientId, {
      headers: { accept: "application/json" },
      redirect: "manual",
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => {});
      console.warn(
        `[oauth] metadata document from ${host} answered ${res.status}`,
      );
      return stored;
    }
    const text = await readLimitedText(res, METADATA_MAX_BYTES);
    if (!text) {
      console.warn(
        `[oauth] metadata document from ${host} is empty or too large`,
      );
      return stored;
    }
    const parsed = parseClientMetadata(JSON.parse(text), clientId);
    if (!parsed.ok) {
      console.warn(
        `[oauth] metadata document from ${host} refused: ${parsed.problem}`,
      );
      return stored;
    }
    await saveMetadataClient(env.DB, clientId, parsed.value, now);
    return { ...parsed.value, clientId, kind: "metadata", fetchedAt: now };
  } catch (error) {
    console.warn(
      `[oauth] metadata document from ${host} could not be read: ${String(error)}`,
    );
    return stored;
  }
}

type Checked =
  | { kind: "ok"; request: AuthorizationRequest; client: StoredClient }
  | { kind: "redirect"; redirect: string }
  | { kind: "error"; error: string; message: string };

/**
 * An authorization request, checked in full. Errors about the client or its
 * redirect URI are shown on the page and never redirect: sending them to an
 * unverified URI is how an open redirector is made. Every other error goes
 * back to the client, at its redirect URI.
 */
async function checkAuthorization(
  c: Ctx,
  query: Record<string, string | undefined>,
  now: number,
): Promise<Checked> {
  const parsed = parseAuthorizationRequest(query, resourceOf(c));
  const clientId = parsed.ok
    ? parsed.request.clientId
    : (parsed.partial.clientId ?? "");
  const redirectUri = parsed.ok
    ? parsed.request.redirectUri
    : (parsed.partial.redirectUri ?? "");
  if (!clientId || !redirectUri)
    return {
      kind: "error",
      error: "invalid_request",
      message: "The app sent an incomplete request.",
    };
  const client = await resolveClient(c.env, clientId, now);
  if (!client)
    return {
      kind: "error",
      error: "invalid_client",
      message: "This app is not registered with EVBook.",
    };
  if (!redirectMatches(client.redirectUris, redirectUri)) {
    return {
      kind: "error",
      error: "invalid_redirect_uri",
      message: "The app asked to be sent somewhere it did not register.",
    };
  }
  if (!parsed.ok) {
    return {
      kind: "redirect",
      redirect: redirectWith(redirectUri, {
        error: parsed.error,
        error_description: parsed.description,
        state: parsed.partial.state,
        iss: issuerOf(c),
      }),
    };
  }
  return { kind: "ok", request: parsed.request, client };
}

/** The issuing half of the token endpoint: a fresh access and refresh token for `grantId`. */
async function issue(c: Ctx, grantId: number, now: number) {
  const access = newSecret(ACCESS_PREFIX);
  const refresh = newSecret(REFRESH_PREFIX);
  await issueTokens(c.env.DB, grantId, {
    accessHash: await sha256Hex(access),
    accessExpiresAt: now + ACCESS_TTL_MS,
    refreshHash: await sha256Hex(refresh),
    refreshExpiresAt: now + REFRESH_TTL_MS,
  });
  c.header("Cache-Control", "no-store");
  c.header("Pragma", "no-cache");
  return c.json({
    access_token: access,
    token_type: "Bearer",
    expires_in: ACCESS_TTL_MS / 1000,
    refresh_token: refresh,
    scope: SCOPE,
  });
}

async function exchangeCode(
  c: Ctx,
  params: Record<string, string>,
  now: number,
) {
  const {
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    client_id: clientId,
  } = params;
  if (!code || !verifier || !redirectUri || !clientId) {
    return oauthError(
      c,
      "invalid_request",
      "code, code_verifier, redirect_uri and client_id are required",
    );
  }
  const spent = await spendToken(c.env.DB, await sha256Hex(code), "code", now);
  if (spent.status === "replayed") {
    // A code used twice: whoever holds the tokens from the first use may not
    // be the app. OAuth 2.1 says to revoke them.
    await revokeGrant(c.env.DB, spent.grantId);
    return oauthError(c, "invalid_grant", "this code was already used");
  }
  if (spent.status === "invalid")
    return oauthError(c, "invalid_grant", "unknown or expired code");
  const { token } = spent;
  const matches =
    token.clientId === clientId &&
    token.redirectUri === redirectUri &&
    token.codeChallenge !== null &&
    (await pkceMatches(verifier, token.codeChallenge)) &&
    token.passwordFp === (await currentFingerprint(c.env)) &&
    (params.resource === undefined ||
      sameResource(params.resource, resourceOf(c)));
  if (!matches) {
    // The code is spent either way; its grant has nothing else in it.
    await revokeGrant(c.env.DB, token.grantId);
    return oauthError(
      c,
      "invalid_grant",
      "the code does not match this client, redirect URI or verifier",
    );
  }
  return issue(c, token.grantId, now);
}

async function refreshTokens(
  c: Ctx,
  params: Record<string, string>,
  now: number,
) {
  const refresh = params.refresh_token;
  if (!refresh)
    return oauthError(c, "invalid_request", "refresh_token is required");
  // Check the target resource before spending the token so a malformed refresh
  // does not burn the client's only refresh token.
  if (
    params.resource !== undefined &&
    !sameResource(params.resource, resourceOf(c))
  ) {
    return oauthError(
      c,
      "invalid_target",
      `this server only issues tokens for ${resourceOf(c)}`,
    );
  }
  const spent = await spendToken(
    c.env.DB,
    await sha256Hex(refresh),
    "refresh",
    now,
  );
  if (spent.status === "replayed") {
    // Rotation means each refresh token works once. Seeing one again means a
    // copy is out there; cut off both holders, and the app signs in again.
    await revokeGrant(c.env.DB, spent.grantId);
    return oauthError(
      c,
      "invalid_grant",
      "this refresh token was already used; the app has been disconnected",
    );
  }
  if (spent.status === "invalid")
    return oauthError(c, "invalid_grant", "unknown or expired refresh token");
  const { token } = spent;
  if (
    (params.client_id !== undefined && params.client_id !== token.clientId) ||
    token.passwordFp !== (await currentFingerprint(c.env))
  ) {
    await revokeGrant(c.env.DB, token.grantId);
    return oauthError(
      c,
      "invalid_grant",
      "this refresh token is no longer valid",
    );
  }
  return issue(c, token.grantId, now);
}

/** The discovery documents and the endpoints apps call themselves: no session, CORS open (src/app.ts). */
export const oauthPublicRoutes = new Hono<{ Bindings: AppEnv }>()
  /** RFC 9728. Served at both names: the bare one and the one for the `/mcp` resource. */
  .get("/.well-known/oauth-protected-resource/mcp", (c) => protectedResource(c))
  .get("/.well-known/oauth-protected-resource", (c) => protectedResource(c))

  /** RFC 8414. */
  .get("/.well-known/oauth-authorization-server", (c) => {
    const issuer = issuerOf(c);
    c.header("Cache-Control", "public, max-age=300");
    return c.json({
      issuer,
      authorization_endpoint: `${issuer}/oauth/authorize`,
      token_endpoint: `${issuer}/oauth/token`,
      registration_endpoint: `${issuer}/oauth/register`,
      revocation_endpoint: `${issuer}/oauth/revoke`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      revocation_endpoint_auth_methods_supported: ["none"],
      scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true,
      authorization_response_iss_parameter_supported: true,
    });
  })

  /** RFC 7591 dynamic registration, open as the MCP spec expects: a client can do nothing without the owner's approval. */
  .post("/oauth/register", async (c) => {
    const now = Date.now();
    if (
      (await recentUnapprovedClients(c.env.DB, now)) >= MAX_UNAPPROVED_PER_HOUR
    ) {
      c.header("Retry-After", "3600");
      return oauthError(
        c,
        "temporarily_unavailable",
        "too many registrations; try again later",
        429,
      );
    }
    const parsed = parseRegistration(await jsonObject(c.req));
    if (!parsed.ok) {
      const error = parsed.problem.includes("redirect")
        ? "invalid_redirect_uri"
        : "invalid_client_metadata";
      return oauthError(c, error, parsed.problem);
    }
    const clientId = await registerClient(c.env.DB, parsed.value, now);
    c.header("Cache-Control", "no-store");
    return c.json(
      {
        client_id: clientId,
        client_id_issued_at: Math.floor(now / 1000),
        client_name: parsed.value.name,
        redirect_uris: parsed.value.redirectUris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      201,
    );
  })

  .post("/oauth/token", async (c) => {
    const params = await formParams(c);
    const now = Date.now();
    if (params.grant_type === "authorization_code")
      return exchangeCode(c, params, now);
    if (params.grant_type === "refresh_token")
      return refreshTokens(c, params, now);
    return oauthError(
      c,
      "unsupported_grant_type",
      "only authorization_code and refresh_token",
    );
  })

  /**
   * RFC 7009: an app disconnecting itself. Any of its tokens ends the whole
   * grant. Always 200, so the answer says nothing about which tokens exist.
   */
  .post("/oauth/revoke", async (c) => {
    const params = await formParams(c);
    if (params.token) {
      const owner = await grantOfToken(c.env.DB, await sha256Hex(params.token));
      if (
        owner &&
        (params.client_id === undefined || params.client_id === owner.clientId)
      ) {
        await revokeGrant(c.env.DB, owner.grantId);
      }
    }
    return c.body(null, 200);
  });

function protectedResource(c: Ctx) {
  c.header("Cache-Control", "public, max-age=300");
  return c.json({
    resource: resourceOf(c),
    authorization_servers: [issuerOf(c)],
    scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "EVBook",
  });
}

/** What the consent page and Settings call, with the owner's session (the /api/v1 guard in src/app.ts). */
export const oauthOwnerRoutes = new Hono<{ Bindings: AppEnv }>()
  .get("/oauth/request", async (c) => {
    const checked = await checkAuthorization(c, c.req.query(), Date.now());
    if (checked.kind === "error")
      return c.json({ error: checked.error, message: checked.message }, 400);
    if (checked.kind === "redirect")
      return c.json({
        kind: "redirect",
        redirect: checked.redirect,
      } satisfies OAuthRequestDto);
    const { client, request } = checked;
    return c.json({
      kind: "consent",
      client: {
        name: client.name,
        redirectHost: redirectHost(request.redirectUri),
        redirectUri: request.redirectUri,
        verifiedBy:
          client.kind === "metadata" ? new URL(client.clientId).host : null,
        connectedBefore: await hasActiveGrant(
          c.env.DB,
          client.clientId,
          await currentFingerprint(c.env),
          Date.now(),
        ),
      },
    } satisfies OAuthRequestDto);
  })

  /**
   * Allow or Deny on the consent page. The request is checked again from
   * scratch: nothing the page was shown earlier is trusted. Answers the URL to
   * send the browser to, with the code or `access_denied`.
   */
  .post("/oauth/decision", async (c) => {
    const body = await jsonObject(c.req);
    const query = body?.query;
    if (
      typeof query !== "object" ||
      query === null ||
      Array.isArray(query) ||
      typeof body?.allow !== "boolean"
    ) {
      return c.json(
        { error: "invalid_request", message: "expected { query, allow }" },
        400,
      );
    }
    const strings = Object.fromEntries(
      Object.entries(query).filter(
        (e): e is [string, string] => typeof e[1] === "string",
      ),
    );
    const now = Date.now();
    const checked = await checkAuthorization(c, strings, now);
    if (checked.kind === "error")
      return c.json({ error: checked.error, message: checked.message }, 400);
    if (checked.kind === "redirect")
      return c.json({ redirect: checked.redirect });
    const { request, client } = checked;
    if (!body.allow) {
      return c.json({
        redirect: redirectWith(request.redirectUri, {
          error: "access_denied",
          state: request.state,
          iss: issuerOf(c),
        }),
      });
    }
    const code = newSecret(CODE_PREFIX);
    await createGrant(c.env.DB, {
      clientId: client.clientId,
      passwordFp: await currentFingerprint(c.env),
      codeHash: await sha256Hex(code),
      codeChallenge: request.codeChallenge,
      redirectUri: request.redirectUri,
      now,
    });
    return c.json({
      redirect: redirectWith(request.redirectUri, {
        code,
        state: request.state,
        iss: issuerOf(c),
      }),
    });
  })

  .get("/oauth/grants", async (c) =>
    c.json(
      await listGrants(c.env.DB, await currentFingerprint(c.env), Date.now()),
    ),
  )

  .delete("/oauth/grants/:id", async (c) => {
    const id = routeId(c.req.param("id"));
    if (id === null) return c.json({ error: "invalid_id" }, 400);
    return (await revokeGrant(c.env.DB, id))
      ? c.body(null, 204)
      : c.json({ error: "not_found" }, 404);
  });

/**
 * The bearer check in front of `/mcp`: null when the request carries a live
 * access token, else the 401 that sends the app to discovery (RFC 9728 §5.1).
 * The session cookie is never accepted here, and a token is never accepted
 * anywhere else.
 */
export async function mcpUnauthorized(c: Ctx): Promise<Response | null> {
  const header = c.req.header("authorization") ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  const challenge = (error?: string) => {
    const parts = [
      `resource_metadata="${resourceMetadataUrl(c)}"`,
      `scope="${SCOPE}"`,
    ];
    if (error) parts.push(`error="${error}"`);
    c.header("WWW-Authenticate", `Bearer ${parts.join(", ")}`);
    return c.json({ error: error ?? "unauthorized" }, 401);
  };
  if (!match) return challenge();
  const now = Date.now();
  const grant = await findAccessToken(
    c.env.DB,
    await sha256Hex(match[1]!),
    now,
  );
  if (!grant) return challenge("invalid_token");
  if (grant.passwordFp !== (await currentFingerprint(c.env))) {
    // The password changed since this app was approved: it is disconnected.
    await revokeGrant(c.env.DB, grant.grantId);
    return challenge("invalid_token");
  }
  await touchGrant(c.env.DB, grant, now);
  return null;
}
