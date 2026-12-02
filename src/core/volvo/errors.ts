import { retryAfterMs } from "../provider/http";

/**
 * What a failed Volvo Cars API call means, and what to do about it.
 *
 * Several distinct conditions share a status code — a refused application key
 * and a refused access token are both 401/403, a market Volvo does not serve
 * and an unknown VIN are both 404 — so the classification reads the message,
 * not only the status. Volvo answers in four body shapes, all handled here.
 */

export type VolvoErrorKind =
  /** 403 "Out of call volume quota": block this API (only) until `retryInMs`. */
  | "quota"
  /** The vcc-api-key was refused. New keys flake for their first hour; retry. */
  | "key_refused"
  /** The access token was refused: refresh once, then the grant is likely gone. */
  | "unauthorized"
  /** 429: pause the car until `retryInMs`. */
  | "rate_limited"
  /** 404 "does not belong to allowed markets": permanent for this car. */
  | "market"
  /** Any other 404: unknown VIN, or removed from the account. */
  | "not_found"
  /** A 403 with no message we recognise: this endpoint is refused for this car. */
  | "forbidden"
  /** 5xx, a non-JSON 200, a timeout, no answer at all: transient. */
  | "unavailable";

export interface VolvoError {
  kind: VolvoErrorKind;
  status: number;
  /** For quota and rate limits: how long to stay away. */
  retryInMs?: number;
  /**
   * The vendor's message, for logs only. It can carry the VIN from the URL, so
   * nothing user-facing is built from it — the kind is what the UI shows.
   */
  message: string;
}

const MAX_MESSAGE = 200;
const KEY_REFUSED = /(subscription|vcc-api|api)[ -]?key/i;
const QUOTA = /out of call volume quota/i;
const MARKET = /does not belong to allowed markets/i;
const DEFAULT_QUOTA_WAIT_MS = 60 * 60_000;
const DEFAULT_RATE_WAIT_MS = 60_000;

/** The human message in any of the four error bodies Volvo is known to send. */
export function errorMessage(body: string): string {
  const trimmed = body.trim();
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === "object") {
      const o = parsed as Record<string, unknown>;
      const nested = o.error;
      if (nested && typeof nested === "object") {
        const n = nested as Record<string, unknown>;
        const parts = [n.message, n.description].filter((p): p is string => typeof p === "string" && p !== "");
        if (parts.length) return parts.join(": ").slice(0, MAX_MESSAGE);
      }
      if (typeof o.message === "string") return o.message.slice(0, MAX_MESSAGE);
    }
  } catch {
    // Not JSON: fall through to the raw text.
  }
  return trimmed.slice(0, MAX_MESSAGE);
}

/** "Quota will be replenished in 18:00:00." → 18 h, in ms. */
export function quotaWaitMs(message: string): number | null {
  const m = /replenished in (\d+):(\d{2}):(\d{2})/i.exec(message);
  if (!m) return null;
  return ((Number(m[1]) * 60 + Number(m[2])) * 60 + Number(m[3])) * 1000;
}

/** `Retry-After` (seconds or an HTTP date) wins, then "in N seconds" in the message. */
export function rateLimitWaitMs(retryAfter: string | null, message: string): number | null {
  const header = retryAfterMs(retryAfter);
  if (header !== null) return header;
  const m = /in (\d+) seconds?/i.exec(message);
  return m ? Number(m[1]) * 1000 : null;
}

export function classify(status: number, body: string, retryAfter: string | null = null): VolvoError {
  const message = errorMessage(body);
  if (status === 403 && QUOTA.test(message)) {
    return { kind: "quota", status, message, retryInMs: quotaWaitMs(message) ?? DEFAULT_QUOTA_WAIT_MS };
  }
  if ((status === 401 || status === 403) && KEY_REFUSED.test(message)) {
    return { kind: "key_refused", status, message };
  }
  if (status === 401) return { kind: "unauthorized", status, message };
  if (status === 429) {
    return {
      kind: "rate_limited",
      status,
      message,
      retryInMs: rateLimitWaitMs(retryAfter, message) ?? DEFAULT_RATE_WAIT_MS,
    };
  }
  if (status === 404 && MARKET.test(message)) return { kind: "market", status, message };
  if (status === 404) return { kind: "not_found", status, message };
  if (status === 403) return { kind: "forbidden", status, message };
  return { kind: "unavailable", status, message };
}

/** The words the car card shows for a failure kind; never the vendor's message, which carries the VIN. */
export const FAILURE_TEXT: Record<VolvoErrorKind | "token", string> = {
  quota: "Volvo's daily call quota is used up for part of the API",
  key_refused: "Volvo refused the API key (vcc-api-key) — check it in Settings",
  unauthorized: "Volvo no longer accepts the sign-in — reconnect in Settings",
  token: "Not connected to Volvo — connect in Settings",
  rate_limited: "Rate limited by Volvo",
  // Seen on a Cypriot EX30 that Home Assistant reads fine: the refusal follows
  // the Volvo application the sign-in went through, not only the car.
  // Volvo judges the market by where the call comes from: a Cypriot EX30
  // was refused from Cloudflare (whose egress geolocates to the US) and read
  // fine from Cyprus.
  market: "Volvo refuses this car's market for calls from where this EVBook runs — see docs/volvo.md (VOLVO_API_HOST)",
  not_found: "Volvo does not know this car on the connected account",
  forbidden: "Volvo refused part of the API for this car",
  unavailable: "Volvo's API did not answer",
};
