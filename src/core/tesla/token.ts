import { jwtClaims } from "../provider/jwt";
import { fetchJson } from "../provider/http";
import { teslaIssuer } from "./issuer";
import { transportFailure, USER_AGENT, type TeslaFailure } from "./ownerapi";

/**
 * Tesla's token endpoint and the two places a Tesla account lives: which
 * issuer refreshes its tokens and which Owner API host serves its cars.
 */

export const GLOBAL_API_HOST = "https://owner-api.teslamotors.com";
export const CHINA_API_HOST = "https://owner-api.vn.cloud.tesla.cn";

/** The token request's deadline, the body included. */
export const TOKEN_DEADLINE_MS = 60_000;

/** The two overrides, as `AppEnv` carries them: an empty string is "not set". */
export interface TeslaHostEnv {
  TESLA_AUTH_ISSUER?: string;
  TESLA_API_HOST?: string;
}

/**
 * The issuer to validate a pasted pair at: `TESLA_AUTH_ISSUER` when set, used as
 * given; otherwise the access token's `iss`, kept only when it is one of
 * Tesla's two issuers (anything else, or a token that is not a JWT, is the
 * global issuer).
 */
export function signInIssuer(env: TeslaHostEnv, accessToken: string): string {
  if (env.TESLA_AUTH_ISSUER) return env.TESLA_AUTH_ISSUER;
  return teslaIssuer(jwtClaims(accessToken)?.iss);
}

/**
 * The issuer to refresh a stored pair at: `TESLA_AUTH_ISSUER` when set;
 * otherwise the stored issuer checked again, since a record stored before the
 * check existed may name another host.
 */
export function refreshIssuer(env: TeslaHostEnv, storedIssuer: unknown): string {
  if (env.TESLA_AUTH_ISSUER) return env.TESLA_AUTH_ISSUER;
  return teslaIssuer(storedIssuer);
}

/**
 * The Owner API host for an account: `TESLA_API_HOST` when set; otherwise
 * China's when the issuer's host ends in `.cn`, else the global one (also for
 * an issuer that is not a URL).
 */
export function apiHostFor(env: TeslaHostEnv, issuer: unknown): string {
  if (env.TESLA_API_HOST) return env.TESLA_API_HOST.replace(/\/+$/, "");
  if (typeof issuer !== "string") return GLOBAL_API_HOST;
  try {
    return new URL(issuer).hostname.toLowerCase().endsWith(".cn") ? CHINA_API_HOST : GLOBAL_API_HOST;
  } catch {
    return GLOBAL_API_HOST;
  }
}

/** A pair Tesla handed out. `refreshToken` replaces the one it was refreshed with: Tesla rotates them. */
export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  /** Seconds the access token lives. */
  expiresIn: number;
}

/**
 * Failures of the token request. 400 and 401 mean Tesla refuses the refresh
 * token (`token_refused`); 504 or the 60 s deadline are `timeout`; anything
 * else, a 2xx of the wrong shape included, is `api_error`.
 */
export type TokenFailure = Extract<TeslaFailure, { kind: "token_refused" | "timeout" | "api_error" }>;

export type TokenOutcome = { ok: true; value: TokenPair } | { ok: false; error: TokenFailure };

/** Exchange `refreshToken` for a new pair at `issuer`. Never throws. */
export async function requestTokens(
  fetchImpl: typeof fetch,
  issuer: string,
  refreshToken: string,
  deadlineMs: number = TOKEN_DEADLINE_MS,
): Promise<TokenOutcome> {
  const fetched = await fetchJson(
    fetchImpl,
    `${issuer.replace(/\/+$/, "")}/token`,
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "User-Agent": USER_AGENT },
      body: JSON.stringify({
        grant_type: "refresh_token",
        scope: "openid email offline_access",
        client_id: "ownerapi",
        refresh_token: refreshToken,
      }),
    },
    deadlineMs,
  );
  if (fetched.kind === "failed") return { ok: false, error: transportFailure(fetched) };
  if (fetched.kind === "status") {
    const { status } = fetched;
    if (status === 400 || status === 401) return { ok: false, error: { kind: "token_refused" } };
    if (status === 504) return { ok: false, error: { kind: "timeout" } };
    // Tesla's body is not quoted: an error from the token endpoint may echo what was sent.
    return { ok: false, error: { kind: "api_error", status, message: `token endpoint answered HTTP ${status}` } };
  }
  const value = fetched.value as Record<string, unknown> | null;
  const accessToken = value?.access_token;
  const newRefresh = value?.refresh_token;
  const expiresIn = value?.expires_in;
  if (
    typeof accessToken !== "string" ||
    !accessToken ||
    typeof newRefresh !== "string" ||
    !newRefresh ||
    typeof expiresIn !== "number" ||
    !Number.isFinite(expiresIn) ||
    expiresIn <= 0
  ) {
    return {
      ok: false,
      error: { kind: "api_error", status: fetched.status, message: "token endpoint answered without a token pair" },
    };
  }
  return { ok: true, value: { accessToken, refreshToken: newRefresh, expiresIn } };
}
