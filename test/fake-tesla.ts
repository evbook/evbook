/**
 * A fake Tesla: the Owner API and Tesla's OAuth token endpoint, behind one
 * `fetch`. Specs pass `fake.fetch` to the client or the token holder, or
 * install it with `spyOn(globalThis, "fetch")`.
 *
 * It holds the service to the contract EVBook relies on (clean-room-specs/M3):
 * a bearer token Tesla issued on every Owner API call, `User-Agent: EVBook`,
 * the token request's JSON body, refresh tokens rotated and a spent one
 * refused, the product id (never `vehicle_id`) in per-car paths, and only the
 * five Owner API requests EVBook may send. Anything else is recorded in
 * `unexpected` and answered 404, so a spec can assert nothing else was sent.
 * VINs and tokens are invented.
 */

export const GLOBAL_ISSUER = "https://auth.tesla.com/oauth2/v3";
export const CHINA_ISSUER = "https://auth.tesla.cn/oauth2/v3";
export const GLOBAL_HOST = "https://owner-api.teslamotors.com";
export const CHINA_HOST = "https://owner-api.vn.cloud.tesla.cn";

export interface FakeVehicle {
  id: number;
  vehicle_id: number;
  vin: string;
  display_name?: string | null;
  state: string | null;
  /** What `vehicle_data` answers for this car. */
  data?: Record<string, unknown>;
}

export interface RecordedCall {
  method: string;
  url: string;
  headers: Headers;
  body: string;
}

/** An answer a spec forces on the next request whose path contains `match`. */
interface Forced {
  match: string;
  status: number;
  body: string;
  headers?: Record<string, string>;
}

interface Account {
  name: string;
  vehicles: FakeVehicle[];
  /** Extra products the account owns (energy products and the like), listed as given. */
  otherProducts: unknown[];
}

export class FakeTesla {
  readonly calls: RecordedCall[] = [];
  /** Requests outside the contract: anything but the five Owner API requests and the token request. */
  readonly unexpected: string[] = [];
  /** Lifetime of each access token handed out, in seconds. */
  expiresIn = 28_800;
  readonly #accounts = new Map<string, Account>();
  /** Refresh token → account name, or "spent" once used. */
  readonly #refreshTokens = new Map<string, string>();
  readonly #accessTokens = new Map<string, string>();
  #forced: Forced[] = [];
  #hangs: string[] = [];
  #held: { match: string; gate: Promise<void> }[] = [];
  #issued = 0;

  /** An account whose pasted refresh token is `refreshToken`. */
  addAccount(name: string, refreshToken: string, vehicles: FakeVehicle[] = [], otherProducts: unknown[] = []): this {
    this.#accounts.set(name, { name, vehicles, otherProducts });
    this.#refreshTokens.set(refreshToken, name);
    return this;
  }

  /** A live access token for `account`, as if a sign-in had happened elsewhere. */
  issueAccess(account: string): string {
    const token = `access-${account}-${++this.#issued}`;
    this.#accessTokens.set(token, account);
    return token;
  }

  /** A live refresh token for `account`, as if one had been issued earlier. */
  issueRefresh(account: string): string {
    const token = `refresh-${account}-${++this.#issued}`;
    this.#refreshTokens.set(token, account);
    return token;
  }

  /** Answer the next request whose path contains `match` with this status and body. */
  failNext(match: string, status: number, body = "{}", headers?: Record<string, string>): this {
    this.#forced.push({ match, status, body, headers });
    return this;
  }

  /** Never answer the next request whose path contains `match`, until its signal aborts. */
  hangNext(match: string): this {
    this.#hangs.push(match);
    return this;
  }

  /** Hold the next request whose path contains `match` until the returned function is called. */
  holdNext(match: string): () => void {
    let release: () => void = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    this.#held.push({ match, gate });
    return release;
  }

  /** Refuse every token of `account`, as Tesla does when the owner changes their password. */
  revoke(account: string): void {
    for (const [token, name] of this.#refreshTokens) if (name === account) this.#refreshTokens.set(token, "revoked");
    for (const [token, name] of this.#accessTokens) if (name === account) this.#accessTokens.delete(token);
  }

  tokenCalls(): RecordedCall[] {
    return this.calls.filter((c) => new URL(c.url).pathname.endsWith("/token"));
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const body = request.method === "GET" ? "" : await request.text();
    this.calls.push({ method: request.method, url: request.url, headers: request.headers, body });

    const held = this.#held.findIndex((h) => url.pathname.includes(h.match));
    if (held !== -1) await this.#held.splice(held, 1)[0]!.gate;

    const hang = this.#hangs.findIndex((m) => url.pathname.includes(m));
    if (hang !== -1) {
      this.#hangs.splice(hang, 1);
      return new Promise<Response>((_, reject) => {
        const signal = init?.signal ?? request.signal;
        if (signal.aborted) reject(signal.reason);
        signal.addEventListener("abort", () => reject(signal.reason));
      });
    }

    const forced = this.#forced.findIndex((f) => url.pathname.includes(f.match));
    if (forced !== -1) {
      const f = this.#forced.splice(forced, 1)[0]!;
      return new Response(f.body, { status: f.status, headers: f.headers });
    }

    if (request.method === "POST" && url.pathname.endsWith("/token")) return this.#token(request, body);
    return this.#ownerApi(request, url, body);
  };

  #token(request: Request, body: string): Response {
    if (request.headers.get("content-type") !== "application/json") return json({ error: "bad content type" }, 400);
    if (request.headers.get("user-agent") !== "EVBook") return json({ error: "no user agent" }, 400);
    if (request.headers.has("authorization")) return json({ error: "unexpected bearer" }, 400);
    let parsed: Record<string, unknown>;
    try {
      parsed = JSON.parse(body) as Record<string, unknown>;
    } catch {
      return json({ error: "invalid_request" }, 400);
    }
    if (
      parsed.grant_type !== "refresh_token" ||
      parsed.client_id !== "ownerapi" ||
      parsed.scope !== "openid email offline_access"
    ) {
      return json({ error: "invalid_request" }, 400);
    }
    const presented = String(parsed.refresh_token);
    const account = this.#refreshTokens.get(presented);
    if (!account || account === "spent" || account === "revoked") return json({ error: "invalid_grant" }, 401);
    // Rotation: the presented token is spent, a new one replaces it.
    this.#refreshTokens.set(presented, "spent");
    const access = this.issueAccess(account);
    const refresh = this.issueRefresh(account);
    return json({ access_token: access, refresh_token: refresh, expires_in: this.expiresIn, token_type: "Bearer" });
  }

  #ownerApi(request: Request, url: URL, body: string): Response {
    if (url.origin !== GLOBAL_HOST && url.origin !== CHINA_HOST && !url.origin.endsWith(".test")) {
      this.unexpected.push(`${request.method} ${request.url}`);
      return json({ error: "unknown host" }, 404);
    }
    if (request.headers.get("user-agent") !== "EVBook") return json({ error: "no user agent" }, 400);
    const bearer = request.headers.get("authorization")?.replace(/^Bearer /, "") ?? "";
    const account = this.#accounts.get(this.#accessTokens.get(bearer) ?? "");
    if (!account) return new Response("", { status: 401 });

    const path = url.pathname;
    if (request.method === "GET" && path === "/api/1/products") {
      return json({ response: [...account.vehicles.map(product), ...account.otherProducts] });
    }
    const match = /^\/api\/1\/vehicles\/(\d+)(\/.*)?$/.exec(path);
    if (!match) {
      this.unexpected.push(`${request.method} ${path}`);
      return json({ error: "not found" }, 404);
    }
    const vehicle = account.vehicles.find((v) => v.id === Number(match[1]));
    const rest = match[2] ?? "";
    const known =
      (request.method === "GET" && (rest === "" || rest === "/vehicle_data")) ||
      (request.method === "POST" && (rest === "/wake_up" || rest === "/command/navigation_request"));
    if (!known) {
      this.unexpected.push(`${request.method} ${path}`);
      return json({ error: "not found" }, 404);
    }
    if (!vehicle) return json({ response: null, error: "not_found", error_description: "" }, 404);
    if (rest === "") return json({ response: { id: vehicle.id, state: vehicle.state } });
    if (rest === "/wake_up") {
      if (vehicle.state === "asleep") vehicle.state = "waking";
      return json({ response: { id: vehicle.id, state: vehicle.state } });
    }
    if (rest === "/vehicle_data") {
      if (vehicle.state !== "online") return json({ error: `vehicle unavailable: {:state=>"${vehicle.state}"}` }, 408);
      return json({ response: vehicle.data ?? { id: vehicle.id, vin: vehicle.vin, state: "online" } });
    }
    // navigation_request
    if (vehicle.state !== "online") return json({ error: "vehicle unavailable" }, 408);
    if (request.headers.get("content-type") !== "application/json") return json({ error: "bad content type" }, 400);
    const command = JSON.parse(body) as { type?: unknown; value?: Record<string, unknown> };
    if (command.type !== "share_ext_content_raw" || typeof command.value?.["android.intent.extra.TEXT"] !== "string") {
      return json({ response: { result: false, reason: "invalid request" } });
    }
    return json({ response: { result: true, reason: "" } });
  }
}

function product(v: FakeVehicle): Record<string, unknown> {
  return { id: v.id, vehicle_id: v.vehicle_id, vin: v.vin, display_name: v.display_name, state: v.state };
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
}

/** A JWT-shaped access token whose payload is `claims` (unsigned: nothing checks the signature). */
export function fakeJwt(claims: object): string {
  const b64 = btoa(JSON.stringify(claims)).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
  return `eyJhbGciOiJSUzI1NiJ9.${b64}.sig`;
}
