import { isTimeout, withDeadline } from "../deadline";

/**
 * HTTP details every provider's client reads the same way.
 */

/**
 * `Retry-After` in milliseconds from `now`: seconds, or an HTTP date. Null when
 * absent or unreadable.
 */
/** The message of a failed fetch whose deadline fired; callers compare against it, not the text. */
export const TIMED_OUT = "timed out";

export function retryAfterMs(value: string | null, now: number = Date.now()): number | null {
  if (!value) return null;
  const v = value.trim();
  if (/^\d+$/.test(v)) return Number(v) * 1000;
  const at = Date.parse(v);
  return Number.isFinite(at) ? Math.max(0, at - now) : null;
}

/** Observed answers are a few KiB; anything near this is not an answer. */
export const MAX_BODY = 1 << 20;

export type Fetched =
  /** A 2xx answer whose body is JSON. */
  | { kind: "json"; status: number; headers: Headers; text: string; value: unknown }
  /** Any other status, for the provider to classify. */
  | { kind: "status"; status: number; headers: Headers; text: string }
  /**
   * No usable answer: too large, not JSON, timed out, or the request failed.
   * `status` is 0 and `headers` null when nothing arrived at all.
   */
  | { kind: "failed"; status: number; headers: Headers | null; message: string };

/**
 * One request to a maker's API, bounded in time (`core/deadline.ts`, the body
 * included) and in size. Never throws: a failure is `failed`, and a refusal is
 * the provider's own to classify.
 */
export async function fetchJson(
  fetchImpl: typeof fetch,
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Fetched> {
  try {
    return await withDeadline(timeoutMs, async (signal): Promise<Fetched> => {
      const res = await fetchImpl(url, { ...init, signal });
      const text = await res.text();
      const { status, headers } = res;
      if (!res.ok) return { kind: "status", status, headers, text: text.slice(0, MAX_BODY) };
      if (text.length > MAX_BODY) return { kind: "failed", status, headers, message: "response too large" };
      try {
        return { kind: "json", status, headers, text, value: JSON.parse(text) as unknown };
      } catch {
        return { kind: "failed", status, headers, message: "response is not JSON" };
      }
    });
  } catch (error) {
    const message = isTimeout(error) ? TIMED_OUT : error instanceof Error ? error.message : String(error);
    return { kind: "failed", status: 0, headers: null, message };
  }
}
