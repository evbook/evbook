import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { FakeTesla, GLOBAL_HOST } from "../../../test/fake-tesla";
import { OWNER_API_DEADLINES, OwnerApi, rateLimitWait, type ApiOutcome, type TeslaFailure } from "./ownerapi";

const CAR = { id: 1, vehicle_id: 2, vin: "5YJ3E7EB0LF000001", display_name: "Bro", state: "online" };

/** A fake with one account (signed in as `token`) and one car. */
function setup(vehicle: Partial<typeof CAR> & { data?: Record<string, unknown> } = {}) {
  const fake = new FakeTesla().addAccount("a", "refresh-a", [{ ...CAR, ...vehicle }]);
  const token = fake.issueAccess("a");
  const api = new OwnerApi(GLOBAL_HOST, { fetch: fake.fetch });
  return { fake, token, api };
}

function failure<T>(outcome: ApiOutcome<T>): TeslaFailure {
  if (outcome.ok) throw new Error(`expected a failure, got ${JSON.stringify(outcome.value)}`);
  return outcome.error;
}

/** Every call the client offers, on car 1. */
function everyCall(api: OwnerApi, token: string): Promise<ApiOutcome<unknown>>[] {
  return [
    api.listVehicles(token),
    api.vehicleState(token, 1),
    api.vehicleData(token, 1),
    api.wake(token, 1),
    api.shareDestination(token, 1, "Somewhere"),
  ];
}

afterEach(() => {
  // Specs that replace the global fetch put it back.
  (globalThis.fetch as unknown as { mockRestore?: () => void }).mockRestore?.();
});

describe("requests", () => {
  it("sends the bearer token and EVBook's user agent, and the body type only with a body", async () => {
    const { fake, token, api } = setup();
    for (const call of everyCall(api, token)) expect((await call).ok).toBe(true);
    expect(fake.calls).toHaveLength(5);
    for (const call of fake.calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${token}`);
      expect(call.headers.get("user-agent")).toBe("EVBook");
      expect(call.headers.get("content-type")).toBe(call.method === "POST" && call.body ? "application/json" : null);
    }
  });

  it("R1: only the five Owner API requests, under the account's host, by product id", async () => {
    const { fake, token, api } = setup();
    await Promise.all(everyCall(api, token));
    expect(fake.unexpected).toEqual([]);
    expect(fake.calls.map((c) => `${c.method} ${new URL(c.url).pathname}`)).toEqual([
      "GET /api/1/products",
      "GET /api/1/vehicles/1",
      "GET /api/1/vehicles/1/vehicle_data",
      "POST /api/1/vehicles/1/wake_up",
      "POST /api/1/vehicles/1/command/navigation_request",
    ]);
    expect(fake.calls.every((c) => c.url.startsWith(`${GLOBAL_HOST}/`))).toBe(true);
  });

  it("asks vehicle_data for every endpoint, location_data included, URL-encoded", async () => {
    const { fake, token, api } = setup();
    await api.vehicleData(token, 1);
    const url = fake.calls[0]!.url;
    expect(url).toContain("endpoints=charge_state%3Bclimate_state%3B");
    expect(new URL(url).searchParams.get("endpoints")).toBe(
      "charge_state;climate_state;closures_state;drive_state;gui_settings;location_data;vehicle_config;vehicle_state;vehicle_data_combo",
    );
  });

  it("R11: uses the global fetch as it is at call time when none is injected", async () => {
    const { fake, token } = setup();
    const api = new OwnerApi(GLOBAL_HOST);
    spyOn(globalThis, "fetch").mockImplementation(fake.fetch as typeof fetch);
    expect((await api.vehicleState(token, 1)).ok).toBe(true);
    expect(fake.calls).toHaveLength(1);
  });
});

describe("discovery", () => {
  it("E26: keeps only vehicles of the right shape", async () => {
    const fake = new FakeTesla().addAccount(
      "a",
      "r",
      [],
      [
        { id: 10, vehicle_id: 20, vin: "VIN1", display_name: "Bro" },
        { id: 99, resource_type: "battery" },
        { vehicle_id: "x" },
      ],
    );
    const api = new OwnerApi(GLOBAL_HOST, { fetch: fake.fetch });
    const result = await api.listVehicles(fake.issueAccess("a"));
    expect(result).toEqual({ ok: true, value: [{ id: 10, vehicle_id: 20, vin: "VIN1", display_name: "Bro" }] });
  });

  it("keeps a vehicle without a display name, as null", async () => {
    const fake = new FakeTesla().addAccount("a", "r", [], [{ id: 10, vehicle_id: 20, vin: "VIN1" }]);
    const api = new OwnerApi(GLOBAL_HOST, { fetch: fake.fetch });
    const result = await api.listVehicles(fake.issueAccess("a"));
    expect(result).toEqual({ ok: true, value: [{ id: 10, vehicle_id: 20, vin: "VIN1", display_name: null }] });
  });

  it("E25: a products response of null is an API error, not an exception", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/products", 200, '{"response":null}');
    expect(failure(await api.listVehicles(token))).toMatchObject({ kind: "api_error" });
  });

  it("E30: each account's token lists that account's cars", async () => {
    const fake = new FakeTesla()
      .addAccount("one", "r1", [{ ...CAR, id: 10, vin: "VIN-ONE" }])
      .addAccount("two", "r2", [{ ...CAR, id: 20, vin: "VIN-TWO" }]);
    const api = new OwnerApi(GLOBAL_HOST, { fetch: fake.fetch });
    const [one, two] = [fake.issueAccess("one"), fake.issueAccess("two")];
    const vins = async (token: string) => {
      const result = await api.listVehicles(token);
      return result.ok ? result.value.map((v) => v.vin) : [];
    };
    expect(await vins(one)).toEqual(["VIN-ONE"]);
    expect(await vins(two)).toEqual(["VIN-TWO"]);
    expect(fake.calls.map((c) => c.headers.get("authorization"))).toEqual([`Bearer ${one}`, `Bearer ${two}`]);
  });
});

describe("probe and telemetry", () => {
  it("E20: the probe answers the state without a vehicle_data request", async () => {
    const { fake, token, api } = setup({ state: "asleep" });
    expect(await api.vehicleState(token, 1)).toEqual({ ok: true, value: { id: 1, state: "asleep" } });
    expect(fake.calls.some((c) => c.url.includes("vehicle_data"))).toBe(false);
  });

  it("passes on any state word, and a missing one as null (normalising is the poller's)", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/vehicles/1", 200, '{"response":{"id":1,"state":"updating"}}');
    expect(await api.vehicleState(token, 1)).toEqual({ ok: true, value: { id: 1, state: "updating" } });
    fake.failNext("/vehicles/1", 200, '{"response":{"id":1}}');
    expect(await api.vehicleState(token, 1)).toEqual({ ok: true, value: { id: 1, state: null } });
  });

  it("R8: returns the vehicle_data object unparsed", async () => {
    const data = { id: 1, charge_state: { battery_level: 63 }, anything: ["kept", "as is"] };
    const { token, api } = setup({ data });
    expect(await api.vehicleData(token, 1)).toEqual({ ok: true, value: data });
  });

  it("E21: vehicle_data answered 408 is the car unavailable", async () => {
    const { token, api } = setup({ state: "asleep" });
    expect(failure(await api.vehicleData(token, 1))).toEqual({ kind: "unavailable" });
  });

  it("E25: a 2xx whose body is not JSON is an API error with its status", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/vehicle_data", 200, "<html>gateway</html>");
    expect(failure(await api.vehicleData(token, 1))).toMatchObject({ kind: "api_error", status: 200 });
  });

  it("a 2xx without `response` is an API error", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/vehicles/1", 200, '{"id":1,"state":"online"}');
    expect(failure(await api.vehicleState(token, 1))).toMatchObject({ kind: "api_error" });
  });
});

describe("commands", () => {
  it("E27: wake succeeds whatever state Tesla reports, and posts to wake_up", async () => {
    const { fake, token, api } = setup({ state: "asleep" });
    expect(await api.wake(token, 1)).toEqual({ ok: true, value: { id: 1, state: "waking" } });
    fake.failNext("/wake_up", 200, '{"response":{"id":1,"state":"asleep"}}');
    expect(await api.wake(token, 1)).toEqual({ ok: true, value: { id: 1, state: "asleep" } });
    expect(fake.calls.map((c) => [c.method, c.body])).toEqual([
      ["POST", ""],
      ["POST", ""],
    ]);
    expect(fake.calls.every((c) => c.url.endsWith("/wake_up"))).toBe(true);
  });

  it("E28: shares a destination as Tesla's share intent", async () => {
    const { fake, token, api } = setup();
    const result = await api.shareDestination(token, 1, "Berliner Str. 1, Berlin", 1_700_000_000_000);
    expect(result).toEqual({ ok: true, value: { result: true, reason: "" } });
    const call = fake.calls[0]!;
    expect(call.url.endsWith("/command/navigation_request")).toBe(true);
    expect(JSON.parse(call.body)).toEqual({
      type: "share_ext_content_raw",
      locale: "en-US",
      timestamp_ms: 1_700_000_000_000,
      value: { "android.intent.extra.TEXT": "Berliner Str. 1, Berlin" },
    });
  });

  it("E28: a refusal is a successful call carrying Tesla's reason", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/navigation_request", 200, '{"response":{"result":false,"reason":"no nav data"}}');
    expect(await api.shareDestination(token, 1, "x")).toEqual({
      ok: true,
      value: { result: false, reason: "no nav data" },
    });
  });

  it("E28: a sleeping car is unavailable, and share destination does not wake it", async () => {
    const { fake, token, api } = setup({ state: "asleep" });
    expect(failure(await api.shareDestination(token, 1, "x"))).toEqual({ kind: "unavailable" });
    expect(fake.calls.map((c) => new URL(c.url).pathname)).toEqual(["/api/1/vehicles/1/command/navigation_request"]);
  });
});

describe("failure situations", () => {
  const cases: [number, string, Record<string, string> | undefined, TeslaFailure][] = [
    [401, "", undefined, { kind: "token_refused" }],
    [404, '{"error":"not_found"}', undefined, { kind: "not_found" }],
    [405, '{"error":"vehicle is currently in service"}', undefined, { kind: "in_service" }],
    [408, '{"error":"vehicle unavailable: {:error=>\\"vehicle unavailable:\\"}"}', undefined, { kind: "unavailable" }],
    [429, "", undefined, { kind: "rate_limited", waitSeconds: 300 }],
    [429, "", { "Retry-After": "0" }, { kind: "rate_limited", waitSeconds: 300 }],
    [429, "", { "Retry-After": "12" }, { kind: "rate_limited", waitSeconds: 12 }],
    [429, "", { "Retry-After": "soon" }, { kind: "rate_limited", waitSeconds: 300 }],
    [403, '{"error":"EXCEEDED_LIMIT"}', undefined, { kind: "account_limit", waitSeconds: 900 }],
    [504, "", undefined, { kind: "timeout" }],
  ];

  for (const [status, body, headers, expected] of cases) {
    it(`E22–E24, E29: HTTP ${status} ${body || JSON.stringify(headers ?? {})} → ${expected.kind}`, async () => {
      const { fake, token, api } = setup();
      fake.failNext("/vehicles/1", status, body, headers);
      expect(failure(await api.vehicleState(token, 1))).toEqual(expected);
    });
  }

  it("E22: an HTTP date about 90 s ahead waits that many seconds, rounded up", async () => {
    expect(rateLimitWait("Thu, 01 Jan 1970 00:01:30 GMT", 500)).toBe(90);
    expect(rateLimitWait("Thu, 01 Jan 1970 00:01:30 GMT", 0)).toBe(90);
    const { fake, token, api } = setup();
    fake.failNext("/vehicles/1", 429, "", { "Retry-After": new Date(Date.now() + 90_000).toUTCString() });
    const got = failure(await api.vehicleState(token, 1));
    expect(got.kind).toBe("rate_limited");
    const wait = (got as { waitSeconds: number }).waitSeconds;
    expect(wait).toBeGreaterThanOrEqual(89);
    expect(wait).toBeLessThanOrEqual(90);
  });

  it("E22: a date in the past waits the default", () => {
    expect(rateLimitWait("Thu, 01 Jan 1970 00:00:01 GMT", 5_000)).toBe(300);
  });

  it("E23: a 403 without EXCEEDED_LIMIT is a generic error with its status", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/vehicles/1", 403, "forbidden");
    expect(failure(await api.vehicleState(token, 1))).toEqual({
      kind: "api_error",
      status: 403,
      message: "HTTP 403: forbidden",
    });
  });

  it("other statuses are generic errors whose log text is short", async () => {
    const { fake, token, api } = setup();
    fake.failNext("/vehicle_data", 500, "x".repeat(5000));
    const got = failure(await api.vehicleData(token, 1));
    expect(got).toMatchObject({ kind: "api_error", status: 500 });
    expect((got as { message: string }).message.length).toBeLessThan(300);
  });

  it("R3: a network failure is a generic error without a status, never a throw", async () => {
    const api = new OwnerApi(GLOBAL_HOST, {
      fetch: (async () => {
        throw new TypeError("fetch failed");
      }) as unknown as typeof fetch,
    });
    for (const call of everyCall(api, "t")) {
      expect(failure(await call)).toEqual({ kind: "api_error", status: null, message: "fetch failed" });
    }
  });

  it("E29: a refused token is token_refused on each of the five requests", async () => {
    const { api } = setup();
    for (const call of everyCall(api, "not-a-token-tesla-issued")) {
      expect(failure(await call)).toEqual({ kind: "token_refused" });
    }
  });

  it("F2: an id that is not on the account is not_found", async () => {
    const { token, api } = setup();
    expect(failure(await api.vehicleState(token, 2))).toEqual({ kind: "not_found" });
  });
});

describe("deadlines", () => {
  it("R4: probe 10 s; discovery, telemetry, wake and share 35 s", () => {
    expect(OWNER_API_DEADLINES).toEqual({
      probe: 10_000,
      discovery: 35_000,
      telemetry: 35_000,
      wake: 35_000,
      share: 35_000,
    });
  });

  it("E24: a request still unanswered at its deadline is a timeout", async () => {
    const { fake, token } = setup();
    const api = new OwnerApi(GLOBAL_HOST, { fetch: fake.fetch, deadlines: { probe: 20, telemetry: 20 } });
    fake.hangNext("/vehicles/1");
    expect(failure(await api.vehicleState(token, 1))).toEqual({ kind: "timeout" });
    fake.hangNext("/vehicle_data");
    expect(failure(await api.vehicleData(token, 1))).toEqual({ kind: "timeout" });
  });

  it("E24: a body that stalls past the deadline is a timeout too", async () => {
    const api = new OwnerApi(GLOBAL_HOST, {
      deadlines: { probe: 20 },
      fetch: (async (_input: RequestInfo | URL, init?: RequestInit) => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('{"response":'));
            init?.signal?.addEventListener("abort", () => controller.error(init.signal!.reason));
          },
        });
        return new Response(stream, { status: 200 });
      }) as typeof fetch,
    });
    expect(failure(await api.vehicleState("t", 1))).toEqual({ kind: "timeout" });
  });

  it("E24: the deadline's timer is cleared when the answer comes early", async () => {
    const { token, api } = setup();
    const set = new Map<unknown, number>();
    const cleared = new Set<unknown>();
    const realSet = globalThis.setTimeout;
    const realClear = globalThis.clearTimeout;
    const setSpy = spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms?: number) => {
      const handle = realSet(fn, ms);
      set.set(handle, ms ?? 0);
      return handle;
    }) as typeof setTimeout);
    const clearSpy = spyOn(globalThis, "clearTimeout").mockImplementation(((
      handle: Parameters<typeof clearTimeout>[0],
    ) => {
      cleared.add(handle);
      realClear(handle);
    }) as typeof clearTimeout);
    try {
      expect((await api.vehicleState(token, 1)).ok).toBe(true);
      expect((await api.vehicleData(token, 1)).ok).toBe(true);
    } finally {
      setSpy.mockRestore();
      clearSpy.mockRestore();
    }
    const deadlines = [...set].filter(([, ms]) => ms === 10_000 || ms === 35_000);
    expect(deadlines.map(([, ms]) => ms)).toEqual([10_000, 35_000]);
    for (const [handle] of deadlines) expect(cleared.has(handle)).toBe(true);
  });

  it("preserves HTTP 2xx status on malformed response shapes so callers do not classify them as network errors", async () => {
    const respond = (body: unknown) =>
      new OwnerApi(GLOBAL_HOST, {
        fetch: (async () => new Response(JSON.stringify(body), { status: 200 })) as typeof fetch,
      });
    expect(failure(await respond({ response: null }).vehicleData("t", 1))).toMatchObject({
      kind: "api_error",
      status: 200,
    });
    expect(failure(await respond({ response: {} }).vehicleState("t", 1))).toMatchObject({
      kind: "api_error",
      status: 200,
    });
    expect(failure(await respond({ response: "not-a-list" }).listVehicles("t"))).toMatchObject({
      kind: "api_error",
      status: 200,
    });
    expect(failure(await respond({ response: { result: "yes" } }).shareDestination("t", 1, "Berlin"))).toMatchObject({
      kind: "api_error",
      status: 200,
    });
  });
});
