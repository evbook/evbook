import { afterEach, beforeEach, describe, expect, it, spyOn, vi } from "bun:test";
import type { FsmData, FsmState } from "../core/fsm";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import type { PolledCar } from "./providerPoll";
import { TeslaPoller } from "./teslaPoll";

const HOST = "https://owner-api.test";
const CAR: PolledCar = { id: 1, vin: "5YJ3E7EB0LF000001", eid: 101, account: "default" };

/** Just enough of `ActorStorage` for the poller: a map. */
function memoryStorage(): ActorStorage & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    data,
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: (async (keyOrEntries: string | Record<string, unknown>, value?: unknown) => {
      const entries = typeof keyOrEntries === "string" ? { [keyOrEntries]: value } : keyOrEntries;
      for (const [k, v] of Object.entries(entries)) data.set(k, v);
    }) as ActorStorage["put"],
    delete: (async (keyOrKeys: string | string[]) =>
      typeof keyOrKeys === "string"
        ? data.delete(keyOrKeys)
        : keyOrKeys.filter((k) => data.delete(k)).length) as ActorStorage["delete"],
    deleteAll: async () => data.clear(),
    list: async () => new Map(),
    getAlarm: async () => alarm,
    setAlarm: async (t: number) => {
      alarm = t;
    },
    deleteAlarm: async () => {
      alarm = null;
    },
  };
}

/** The account's token holder, as the poller sees it, counting what it is asked. */
function fakeAuth(signedIn = true) {
  const auth = {
    signedIn,
    refreshOk: true,
    contexts: 0,
    refreshes: 0,
    getAccessContext: async () => {
      auth.contexts += 1;
      return auth.signedIn ? { token: "access-1", apiHost: HOST, expiresAt: Date.now() + 8 * 3600_000 } : null;
    },
    forceRefresh: async () => {
      auth.refreshes += 1;
      return auth.refreshOk;
    },
  };
  return auth;
}

function poller(auth = fakeAuth()) {
  const env = { ENCRYPTION_KEY: "test-encryption-key", actors: { auth: () => auth } } as unknown as AppEnv;
  const storage = memoryStorage();
  return { poller: new TeslaPoller(storage, env), storage, auth };
}

function fsm(state: FsmState): FsmData {
  return { state, lastUsedAt: 0, lastStateChangeAt: 0, lastResponse: null, onlineProbeStreak: 0 };
}

/** Online: the pass asks for vehicle_data. Asleep: it only probes, which never wakes the car. */
const ONLINE = fsm({ name: "online" });
const ASLEEP = fsm({ name: "asleep" });

/** Answers every Owner API call with `status`, or the probe with an asleep car when `status` is 200. */
function stubTesla(status: () => number): string[] {
  const urls: string[] = [];
  spyOn(globalThis, "fetch").mockImplementation((async (input: RequestInfo | URL) => {
    const url = String(input instanceof Request ? input.url : input);
    urls.push(url);
    const code = status();
    if (code !== 200) return new Response("nope", { status: code });
    return Response.json({ response: { id: CAR.eid, state: "asleep" } });
  }) as typeof fetch);
  return urls;
}

beforeEach(() => {
  // The poller logs Tesla's own text for an API error; keep the run quiet.
  spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("TeslaPoller.pass", () => {
  it("waits five minutes, without calling Tesla, while the account is signed out", async () => {
    const urls = stubTesla(() => 200);
    const { poller: p } = poller(fakeAuth(false));
    expect(await p.pass(CAR, ONLINE)).toEqual({ kind: "wait", untilMs: 5 * 60_000, error: "Not signed in to Tesla" });
    expect(urls).toEqual([]);
  });

  it("waits ten minutes for a car with no Tesla id", async () => {
    const urls = stubTesla(() => 200);
    const { poller: p } = poller();
    expect(await p.pass({ ...CAR, eid: null }, ONLINE)).toEqual({
      kind: "wait",
      untilMs: 10 * 60_000,
      error: "Car has no Tesla id",
    });
    expect(urls).toEqual([]);
  });

  it("only probes a sleeping car, and reports what the probe saw", async () => {
    const urls = stubTesla(() => 200);
    const { poller: p } = poller();
    expect(await p.pass(CAR, ASLEEP)).toEqual({ kind: "probe", state: "asleep" });
    expect(urls).toEqual([`${HOST}/api/1/vehicles/${CAR.eid}`]);
  });

  it("backs off per state on an API error, and pauses five minutes once the breaker trips", async () => {
    stubTesla(() => 500);
    const { poller: p } = poller();
    const error = "Tesla API error (unknown)";
    // An online car retries after 20 s, TeslaMate's interval for the state.
    expect(await p.pass(CAR, ONLINE)).toEqual({ kind: "wait", untilMs: 20_000, error });
    expect(await p.pass(CAR, ONLINE)).toEqual({ kind: "wait", untilMs: 20_000, error });
    // The third inside ten minutes trips it.
    expect(await p.pass(CAR, ONLINE)).toEqual({ kind: "wait", untilMs: 5 * 60_000, error });
    // Tripping resets it: the next error starts a fresh count.
    expect(await p.pass(CAR, ONLINE)).toEqual({ kind: "wait", untilMs: 20_000, error });
  });

  it("starts the breaker's count again after a pass that worked", async () => {
    let status = 500;
    stubTesla(() => status);
    const { poller: p } = poller();
    await p.pass(CAR, ONLINE);
    await p.pass(CAR, ONLINE);
    status = 200;
    expect((await p.pass(CAR, ASLEEP)).kind).toBe("probe");
    status = 500;
    expect(await p.pass(CAR, ONLINE)).toMatchObject({ untilMs: 20_000 });
    expect(await p.pass(CAR, ONLINE)).toMatchObject({ untilMs: 20_000 });
  });

  it("answers a 401 with one forced refresh and a retry in 5 s, and pauses on a second 401 right after", async () => {
    stubTesla(() => 401);
    const { poller: p, auth } = poller();

    expect(await p.pass(CAR, ASLEEP)).toEqual({ kind: "wait", untilMs: 5_000, error: "Token refreshed, retrying" });
    expect(auth.refreshes).toBe(1);

    // The refreshed token is refused too: no second refresh, a pause instead.
    expect(await p.pass(CAR, ASLEEP)).toEqual({
      kind: "wait",
      untilMs: 5 * 60_000,
      error: "Tesla refuses this account's tokens",
    });
    expect(auth.refreshes).toBe(1);
    // Each 401 dropped the cached token, so every pass asked the account again.
    expect(auth.contexts).toBe(2);

    // After the pause the cycle starts over with one more refresh.
    expect(await p.pass(CAR, ASLEEP)).toMatchObject({ untilMs: 5_000 });
    expect(auth.refreshes).toBe(2);
  });

  it("refreshes again on a later 401 once a pass in between has worked", async () => {
    let status = 401;
    stubTesla(() => status);
    const { poller: p, auth } = poller();
    await p.pass(CAR, ASLEEP);
    status = 200;
    expect((await p.pass(CAR, ASLEEP)).kind).toBe("probe");
    status = 401;
    expect(await p.pass(CAR, ASLEEP)).toMatchObject({ untilMs: 5_000, error: "Token refreshed, retrying" });
    expect(auth.refreshes).toBe(2);
  });

  it("pauses five minutes when the forced refresh itself fails", async () => {
    stubTesla(() => 401);
    const auth = fakeAuth();
    auth.refreshOk = false;
    const { poller: p } = poller(auth);
    expect(await p.pass(CAR, ASLEEP)).toEqual({ kind: "wait", untilMs: 5 * 60_000, error: "Tesla tokens are invalid" });
  });

  it("reuses the access token between passes instead of asking the account every time", async () => {
    stubTesla(() => 200);
    const { poller: p, auth } = poller();
    await p.pass(CAR, ASLEEP);
    await p.pass(CAR, ASLEEP);
    expect(auth.contexts).toBe(1);
  });
});

describe("TeslaPoller.restart", () => {
  it("forgets the cached token, the breakers and a pending refusal", async () => {
    let status = 200;
    stubTesla(() => status);
    const { poller: p, auth } = poller();

    await p.pass(CAR, ASLEEP);
    expect(auth.contexts).toBe(1);

    // Two API errors: one short of the breaker.
    status = 500;
    await p.pass(CAR, ONLINE);
    await p.pass(CAR, ONLINE);

    await p.restart();

    // The count starts over: two more errors still back off briefly.
    expect(await p.pass(CAR, ONLINE)).toMatchObject({ untilMs: 20_000 });
    // And the token was asked for afresh rather than read from the cache.
    expect(auth.contexts).toBe(2);
    expect(await p.pass(CAR, ONLINE)).toMatchObject({ untilMs: 20_000 });
    expect(await p.pass(CAR, ONLINE)).toMatchObject({ untilMs: 5 * 60_000 });

    // A 401 answered with a refresh, then a restart: the next 401 refreshes again.
    status = 401;
    expect(await p.pass(CAR, ASLEEP)).toMatchObject({ untilMs: 5_000 });
    await p.restart();
    expect(await p.pass(CAR, ASLEEP)).toMatchObject({ untilMs: 5_000, error: "Token refreshed, retrying" });
    expect(auth.refreshes).toBe(2);
  });
});
