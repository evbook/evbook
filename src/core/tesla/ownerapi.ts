import { TIMED_OUT, fetchJson, retryAfterMs, type Fetched } from "../provider/http";
import { obj } from "../provider/reading";

/**
 * Client for Tesla's Owner API: the five requests EVBook sends to it.
 *
 *   - `listVehicles`  GET  /api/1/products                       (discovery)
 *   - `vehicleState`  GET  /api/1/vehicles/{id}                  (probe; never wakes the car)
 *   - `vehicleData`   GET  /api/1/vehicles/{id}/vehicle_data     (telemetry; may wake it)
 *   - `wake`          POST /api/1/vehicles/{id}/wake_up
 *   - `shareDestination` POST /api/1/vehicles/{id}/command/navigation_request
 *
 * Wake and share destination are the only commands: the Owner API accepts
 * nothing else without Tesla's signed command protocol, and EVBook is
 * read-only towards cars otherwise. Do not add another.
 *
 * No call throws for an HTTP or network failure. Each answers `{ok: true, value}`
 * or `{ok: false, error}`, where `error` is exactly one `TeslaFailure`.
 */

/** One car on a Tesla account, as discovery stores it (`cars.eid`, `cars.vid`, `cars.vin`, `cars.name`). */
export interface AccountVehicle {
  /** Tesla's product id: the `{id}` of every per-car request (`cars.eid`). */
  id: number;
  vehicle_id: number;
  vin: string;
  display_name?: string | null;
}

/** What the probe and wake answer: the car's id and the state Tesla reports for it, unnormalised. */
export interface VehicleState {
  id: number;
  /** `online`, `asleep`, `offline`, `waking` or another word; null when Tesla sent none. */
  state: string | null;
}

/** What share destination answers. `result: false` is the car refusing; `reason` says why. */
export interface ShareResult {
  result: boolean | null;
  reason: string | null;
}

/**
 * Why a call to Tesla failed, one kind per situation:
 *
 * | kind            | Situation                                   | From                          |
 * |-----------------|---------------------------------------------|-------------------------------|
 * | `token_refused` | the token was refused                       | 401 (token endpoint: 400/401) |
 * | `not_found`     | no such vehicle on this account             | 404                           |
 * | `in_service`    | the vehicle is in service mode              | 405                           |
 * | `unavailable`   | the vehicle is asleep or unreachable        | 408                           |
 * | `rate_limited`  | rate limited; `waitSeconds` from Retry-After, else 300 | 429                |
 * | `account_limit` | account allowance exceeded; `waitSeconds` 900 | 403 with `EXCEEDED_LIMIT`   |
 * | `timeout`       | Tesla or the car did not answer in time     | 504, or the deadline ran out  |
 * | `api_error`     | anything else                               | other statuses, network errors, a 2xx of the wrong shape |
 *
 * `message` on `api_error` is for logs only: it may quote Tesla's body and is
 * never what an owner should be shown.
 */
export type TeslaFailure =
  | { kind: "token_refused" }
  | { kind: "not_found" }
  | { kind: "in_service" }
  | { kind: "unavailable" }
  | { kind: "rate_limited"; waitSeconds: number }
  | { kind: "account_limit"; waitSeconds: number }
  | { kind: "timeout" }
  | { kind: "api_error"; status: number | null; message: string };

export type ApiOutcome<T> = { ok: true; value: T } | { ok: false; error: TeslaFailure };

/** Deadlines per request, in ms, the body included (`core/deadline.ts`). */
export const OWNER_API_DEADLINES = {
  probe: 10_000,
  discovery: 35_000,
  telemetry: 35_000,
  wake: 35_000,
  share: 35_000,
} as const;

/** The 429 wait when Tesla sends no usable `Retry-After`. */
export const DEFAULT_RATE_LIMIT_WAIT_S = 300;
/** The wait after a 403 `EXCEEDED_LIMIT`. */
export const ACCOUNT_LIMIT_WAIT_S = 900;
/** How much of Tesla's body an `api_error` message keeps. */
const MAX_EXCERPT = 200;

/** The `endpoints` list of the telemetry read. `location_data` is what makes newer firmware include the position. */
const TELEMETRY_ENDPOINTS = [
  "charge_state",
  "climate_state",
  "closures_state",
  "drive_state",
  "gui_settings",
  "location_data",
  "vehicle_config",
  "vehicle_state",
  "vehicle_data_combo",
].join(";");

export const USER_AGENT = "EVBook";

export interface OwnerApiOptions {
  /** Used instead of the runtime's global `fetch`, which is otherwise looked up at each call. */
  fetch?: typeof fetch;
  /** Deadlines to use instead of `OWNER_API_DEADLINES` (tests). */
  deadlines?: Partial<Record<keyof typeof OWNER_API_DEADLINES, number>>;
}

export class OwnerApi {
  readonly #fetch: typeof fetch;
  readonly #deadlines: Record<keyof typeof OWNER_API_DEADLINES, number>;

  /** `baseUrl` is the account's Owner API host (`apiHostFor`), without a trailing slash. */
  constructor(
    readonly baseUrl: string,
    options: OwnerApiOptions = {},
  ) {
    // Looked up per call: the gate tests replace the global after start-up.
    this.#fetch = options.fetch ?? ((...a) => fetch(...a));
    this.#deadlines = { ...OWNER_API_DEADLINES, ...options.deadlines };
  }

  /** The cars on the account behind `accessToken`; energy products and malformed entries are left out. */
  async listVehicles(accessToken: string): Promise<ApiOutcome<AccountVehicle[]>> {
    const answer = await this.#request("GET", "/api/1/products", accessToken, this.#deadlines.discovery);
    if (!answer.ok) return answer;
    if (!Array.isArray(answer.value)) return shapeError("products: response is not a list", answer.status);
    return { ok: true, value: answer.value.flatMap((entry) => vehicleOf(entry) ?? []) };
  }

  /** The car's reported state. Never wakes the car: the only read allowed on a car believed asleep. */
  async vehicleState(accessToken: string, id: number): Promise<ApiOutcome<VehicleState>> {
    const answer = await this.#request("GET", `/api/1/vehicles/${id}`, accessToken, this.#deadlines.probe);
    if (!answer.ok) return answer;
    return stateOf(answer.value, "vehicle", answer.status);
  }

  /**
   * The full `vehicle_data` object, unparsed (the kept wire schema parses it).
   * This read can wake the car and keeps it awake.
   */
  async vehicleData(accessToken: string, id: number): Promise<ApiOutcome<Record<string, unknown>>> {
    const query = `endpoints=${encodeURIComponent(TELEMETRY_ENDPOINTS)}`;
    const answer = await this.#request(
      "GET",
      `/api/1/vehicles/${id}/vehicle_data?${query}`,
      accessToken,
      this.#deadlines.telemetry,
    );
    if (!answer.ok) return answer;
    if (!isObject(answer.value)) return shapeError("vehicle_data: response is not an object", answer.status);
    return { ok: true, value: answer.value };
  }

  /**
   * Ask the car to wake. Succeeds on any 2xx of the probe's shape, whatever
   * state it reports (usually still `asleep` or `waking`): whether the car
   * woke is for later reads to find out.
   */
  async wake(accessToken: string, id: number): Promise<ApiOutcome<VehicleState>> {
    const answer = await this.#request("POST", `/api/1/vehicles/${id}/wake_up`, accessToken, this.#deadlines.wake);
    if (!answer.ok) return answer;
    return stateOf(answer.value, "wake_up", answer.status);
  }

  /**
   * Send `destination` (an address or a place, as text) to the car's
   * navigation. Does not wake the car. A 2xx with `result: false` is a
   * successful call: the car refused, and `reason` says why.
   */
  async shareDestination(
    accessToken: string,
    id: number,
    destination: string,
    now: number = Date.now(),
  ): Promise<ApiOutcome<ShareResult>> {
    const body = {
      type: "share_ext_content_raw",
      locale: "en-US",
      timestamp_ms: now,
      value: { "android.intent.extra.TEXT": destination },
    };
    const answer = await this.#request(
      "POST",
      `/api/1/vehicles/${id}/command/navigation_request`,
      accessToken,
      this.#deadlines.share,
      body,
    );
    if (!answer.ok) return answer;
    const value = answer.value;
    if (!isObject(value)) return shapeError("navigation_request: response is not an object", answer.status);
    const result = value.result;
    const reason = value.reason;
    if (result !== undefined && result !== null && typeof result !== "boolean") {
      return shapeError("navigation_request: result is not a boolean", answer.status);
    }
    return {
      ok: true,
      value: { result: result ?? null, reason: typeof reason === "string" ? reason : null },
    };
  }

  /** One request; the `response` of a 2xx (with its HTTP status), or the failure. */
  async #request(
    method: "GET" | "POST",
    path: string,
    accessToken: string,
    deadlineMs: number,
    body?: unknown,
  ): Promise<{ ok: true; status: number; value: unknown } | { ok: false; error: TeslaFailure }> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${accessToken}`,
      "User-Agent": USER_AGENT,
    };
    if (body !== undefined) headers["Content-Type"] = "application/json";
    const fetched = await fetchJson(
      this.#fetch,
      `${this.baseUrl}${path}`,
      { method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
      deadlineMs,
    );
    if (fetched.kind !== "json") return { ok: false, error: ownerApiFailure(fetched) };
    if (!isObject(fetched.value) || !("response" in fetched.value)) {
      return shapeError(`HTTP ${fetched.status}: answer has no "response"`, fetched.status);
    }
    return { ok: true, status: fetched.status, value: fetched.value.response };
  }
}

/** The failure an Owner API answer that is not a usable 2xx stands for. */
function ownerApiFailure(fetched: Exclude<Fetched, { kind: "json" }>, now: number = Date.now()): TeslaFailure {
  if (fetched.kind === "failed") return transportFailure(fetched);
  const { status, headers, text } = fetched;
  switch (status) {
    case 401:
      return { kind: "token_refused" };
    case 404:
      return { kind: "not_found" };
    case 405:
      return { kind: "in_service" };
    case 408:
      return { kind: "unavailable" };
    case 429:
      return { kind: "rate_limited", waitSeconds: rateLimitWait(headers.get("Retry-After"), now) };
    case 504:
      return { kind: "timeout" };
  }
  if (status === 403 && text.includes("EXCEEDED_LIMIT")) {
    return { kind: "account_limit", waitSeconds: ACCOUNT_LIMIT_WAIT_S };
  }
  return { kind: "api_error", status, message: `HTTP ${status}${excerpt(text)}` };
}

/** A request that brought no usable answer: the deadline, the network, or a body that is not JSON. */
export function transportFailure(
  fetched: Extract<Fetched, { kind: "failed" }>,
): Extract<TeslaFailure, { kind: "timeout" | "api_error" }> {
  // `fetchJson` says "timed out" only when its deadline fired (or the runtime's own timeout did).
  if (fetched.message === TIMED_OUT) return { kind: "timeout" };
  return {
    kind: "api_error",
    status: fetched.status || null,
    message: fetched.status ? `HTTP ${fetched.status}: ${fetched.message}` : fetched.message.slice(0, MAX_EXCERPT),
  };
}

/** F5's wait: a `Retry-After` that gives a positive duration, rounded up to whole seconds; otherwise 300 s. */
export function rateLimitWait(retryAfter: string | null, now: number = Date.now()): number {
  const ms = retryAfterMs(retryAfter, now);
  return ms !== null && ms > 0 ? Math.ceil(ms / 1000) : DEFAULT_RATE_LIMIT_WAIT_S;
}

function excerpt(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, " ");
  if (!trimmed) return "";
  return `: ${trimmed.length > MAX_EXCERPT ? `${trimmed.slice(0, MAX_EXCERPT)}…` : trimmed}`;
}

function shapeError(message: string, status: number | null = null): { ok: false; error: TeslaFailure } {
  return { ok: false, error: { kind: "api_error", status, message } };
}

function isObject(value: unknown): value is Record<string, unknown> {
  return obj(value) !== null;
}

/** A product that is a vehicle of the expected shape, or null (energy products have no `vehicle_id`). */
function vehicleOf(entry: unknown): AccountVehicle | null {
  if (!isObject(entry)) return null;
  const { id, vehicle_id, vin, display_name } = entry;
  if (typeof id !== "number" || !Number.isFinite(id)) return null;
  if (typeof vehicle_id !== "number" || !Number.isFinite(vehicle_id)) return null;
  if (typeof vin !== "string") return null;
  return { id, vehicle_id, vin, display_name: typeof display_name === "string" ? display_name : null };
}

function stateOf(value: unknown, what: string, status: number): ApiOutcome<VehicleState> {
  if (!isObject(value) || typeof value.id !== "number") {
    return shapeError(`${what}: response has no vehicle id`, status);
  }
  const state = value.state;
  if (state !== undefined && state !== null && typeof state !== "string") {
    return shapeError(`${what}: state is not text`, status);
  }
  return { ok: true, value: { id: value.id, state: state ?? null } };
}
