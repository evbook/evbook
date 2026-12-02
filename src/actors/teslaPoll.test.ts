import { afterEach, beforeEach, describe, expect, it, setSystemTime, spyOn } from "bun:test";
import { FakeTesla, GLOBAL_HOST } from "../../test/fake-tesla";
import { parked } from "../../test/fixtures";
import { memoryStorage, type MemoryStorage } from "../../test/memory-storage";
import { step } from "../core/machine/machine";
import { DEFAULT_SLEEP_SETTINGS } from "../core/machine/rules";
import { freshState, type MachineState, type Phase } from "../core/machine/state";
import type { AppEnv } from "../platform/env";
import type { PassResult, PolledCar } from "./providerPoll";
import { ASLEEP_WAKE_FIRST, TOKENS_INVALID, TeslaPoller, probeState } from "./teslaPoll";

/**
 * The Tesla poller against clean-room-specs/M6 R18–R43, with a fake token
 * holder and the fake Owner API (test/fake-tesla.ts). Test names carry the
 * spec's edge-case ids.
 */

const KEY = "test-encryption-key";
const EID = 10;
const NOW = 1_700_000_000_000;
const MIN = 60_000;

class FakeHolder {
  asks = 0;
  refreshes = 0;
  refreshWorks = true;
  signedIn = true;
  expiresIn = 8 * 60 * MIN;
  constructor(
    private readonly tesla: FakeTesla,
    private readonly account: string,
    /** A token Tesla does not know, so that every call is refused. */
    public refused = false,
  ) {}

  async getAccessContext() {
    this.asks++;
    if (!this.signedIn) return null;
    const token = this.refused ? "revoked-token" : this.tesla.issueAccess(this.account);
    return { token, apiHost: GLOBAL_HOST, expiresAt: Date.now() + this.expiresIn };
  }

  async forceRefresh() {
    this.refreshes++;
    return this.refreshWorks;
  }
}

let tesla: FakeTesla;
let storage: MemoryStorage;
let holders: Map<string, FakeHolder>;
let fetchSpy: ReturnType<typeof spyOn>;
let vehicle: { id: number; vehicle_id: number; vin: string; state: string | null; data?: Record<string, unknown> };

beforeEach(() => {
  setSystemTime(new Date(NOW));
  tesla = new FakeTesla();
  vehicle = { id: EID, vehicle_id: 20, vin: "VIN1", state: "online", data: parked({ at: NOW }) };
  tesla.addAccount("default", "refresh-1", [vehicle]);
  tesla.addAccount("other", "refresh-2", [{ ...vehicle }]);
  holders = new Map([
    ["default", new FakeHolder(tesla, "default")],
    ["other", new FakeHolder(tesla, "other")],
  ]);
  storage = memoryStorage();
  fetchSpy = spyOn(globalThis, "fetch").mockImplementation(tesla.fetch as never);
});

afterEach(() => {
  fetchSpy.mockRestore();
  setSystemTime();
});

function poller(): TeslaPoller {
  const env = { ENCRYPTION_KEY: KEY, actors: { auth: (account = "default") => holders.get(account)! } };
  return new TeslaPoller(storage, env as unknown as AppEnv);
}

const car = (overrides: Partial<PolledCar> = {}): PolledCar => ({
  id: 1,
  vin: "VIN1",
  eid: EID,
  account: "default",
  ...overrides,
});

function state(phase: Phase, overrides: Partial<MachineState> = {}): MachineState {
  const base = freshState(NOW);
  const open = {
    drive: phase === "driving" ? { id: 1, lost: 0 } : null,
    chargeId: phase === "charging" ? 1 : null,
    updateId: phase === "updating" ? 1 : null,
  };
  return { ...base, ...open, phase, ...overrides };
}

const ownerCalls = () => tesla.calls.filter((c) => !c.url.endsWith("/token")).map((c) => new URL(c.url).pathname);
const dataCalls = () => ownerCalls().filter((p) => p.endsWith("/vehicle_data"));

/** Hand a probe result to the machine, as the runtime does, to get the next pass's state. */
function after(s: MachineState, result: PassResult): MachineState {
  if (result.kind !== "probe") throw new Error(`expected a probe, got ${result.kind}`);
  return step(s, { kind: "status", status: result.state }, { now: Date.now(), settings: DEFAULT_SLEEP_SETTINGS }).state;
}

describe("what a pass reads", () => {
  it("E24: an asleep car with no online read counted: one status read, never vehicle_data, even when it says online", async () => {
    const result = await poller().pass(car(), state("asleep"));
    expect(result).toEqual({ kind: "probe", state: "online" });
    expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}`]);
  });

  it("E25: asleep, online (no data), then online plus a full reading; and asleep/online/asleep/online never reads data", async () => {
    let s = state("asleep");
    s = after(s, await poller().pass(car(), s));
    expect(dataCalls()).toHaveLength(0);
    const second = await poller().pass(car(), s);
    expect(second.kind).toBe("event");
    expect(dataCalls()).toHaveLength(1);

    tesla.calls.length = 0;
    let t = state("asleep");
    for (const answer of ["online", "asleep", "online"]) {
      vehicle.state = answer;
      t = after(t, await poller().pass(car(), t));
    }
    expect(dataCalls()).toHaveLength(0);
  });

  it("E27: falling asleep, the status read says online, vehicle_data answers 408: reported as asleep", async () => {
    tesla.failNext("/vehicle_data", 408, '{"error":"vehicle unavailable"}');
    expect(await poller().pass(car(), state("falling_asleep"))).toEqual({ kind: "probe", state: "asleep" });
    expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}`, `/api/1/vehicles/${EID}/vehicle_data`]);
  });

  it("E26: an online car whose vehicle_data answers 408 gets a status read, and what it says is reported", async () => {
    vehicle.state = "asleep";
    expect(await poller().pass(car(), state("online"))).toEqual({ kind: "probe", state: "asleep" });
    expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}/vehicle_data`, `/api/1/vehicles/${EID}`]);
  });

  it("R19: online and asleep pass through; offline, waking, missing or anything else is offline", () => {
    expect(["online", "asleep", "offline", "waking", null, undefined, "dreaming"].map(probeState)).toEqual([
      "online",
      "asleep",
      "offline",
      "offline",
      "offline",
      "offline",
      "offline",
    ]);
  });

  it("R18: online, driving, charging and updating ask for the full reading directly", async () => {
    for (const phase of ["online", "driving", "charging", "updating"] as Phase[]) {
      tesla.calls.length = 0;
      expect((await poller().pass(car(), state(phase))).kind).toBe("event");
      expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}/vehicle_data`]);
    }
  });
});

describe("before any call, and the token", () => {
  it("E23: a car with no Tesla id waits 10 minutes, calling nothing", async () => {
    const result = await poller().pass(car({ eid: null }), state("online"));
    expect(result).toEqual({ kind: "wait", untilMs: 600_000, error: expect.stringMatching(/Tesla id/) });
    expect(tesla.calls).toHaveLength(0);
  });

  it("E22: signed out waits 5 minutes, calling nothing", async () => {
    holders.get("default")!.signedIn = false;
    const result = await poller().pass(car(), state("online"));
    expect(result).toEqual({ kind: "wait", untilMs: 300_000, error: expect.stringMatching(/not signed in/) });
    expect(tesla.calls).toHaveLength(0);
  });

  it("E39: a cached token with 4 minutes left is fetched again", async () => {
    const holder = holders.get("default")!;
    holder.expiresIn = 4 * MIN;
    await poller().pass(car(), state("online"));
    await poller().pass(car(), state("online"));
    expect(holder.asks).toBe(2);
  });

  it("E38: a token cached for one account is not used for a car on another", async () => {
    await poller().pass(car(), state("online"));
    await poller().pass(car({ account: "other" }), state("online"));
    expect(holders.get("default")!.asks).toBe(1);
    expect(holders.get("other")!.asks).toBe(1);
  });

  it("E37: two passes within 15 minutes ask the holder once; the cache is encrypted", async () => {
    await poller().pass(car(), state("online"));
    setSystemTime(new Date(NOW + 14 * MIN));
    await poller().pass(car(), state("online"));
    expect(holders.get("default")!.asks).toBe(1);
    expect(JSON.stringify([...storage.data.values()])).not.toContain(GLOBAL_HOST);
    setSystemTime(new Date(NOW + 16 * MIN));
    await poller().pass(car(), state("online"));
    expect(holders.get("default")!.asks).toBe(2);
  });

  it("R24: a cache that cannot be decrypted is ignored and fetched again", async () => {
    await poller().pass(car(), state("online"));
    const env = { ENCRYPTION_KEY: "another-key", actors: { auth: () => holders.get("default")! } };
    const result = await new TeslaPoller(storage, env as unknown as AppEnv).pass(car(), state("online"));
    expect(result.kind).toBe("event");
    expect(holders.get("default")!.asks).toBe(2);
  });
});

describe("refused tokens", () => {
  it("E35: a 401 whose forced refresh fails waits 5 minutes: Tesla tokens are invalid", async () => {
    holders.set("default", new FakeHolder(tesla, "default", true));
    holders.get("default")!.refreshWorks = false;
    expect(await poller().pass(car(), state("online"))).toEqual({
      kind: "wait",
      untilMs: 300_000,
      error: TOKENS_INVALID,
    });
  });

  it("E32: a 401 on every call: refresh and 5 s; then a 5-minute pause; then one more refresh", async () => {
    const holder = new FakeHolder(tesla, "default", true);
    holders.set("default", holder);
    const first = await poller().pass(car(), state("online"));
    const second = await poller().pass(car(), state("online"));
    const third = await poller().pass(car(), state("online"));
    expect(first).toEqual({ kind: "wait", untilMs: 5_000, error: expect.stringMatching(/refreshed/) });
    expect(second).toEqual({ kind: "wait", untilMs: 300_000, error: expect.stringMatching(/refuses/) });
    expect(third).toMatchObject({ kind: "wait", untilMs: 5_000 });
    expect(holder.asks).toBe(3);
    expect(holder.refreshes).toBe(2);
  });

  it("E36: a 401, a 500, then a 401: the third pauses 5 minutes without refreshing", async () => {
    const holder = holders.get("default")!;
    tesla.failNext("/vehicle_data", 401);
    expect(await poller().pass(car(), state("online"))).toMatchObject({ untilMs: 5_000 });
    tesla.failNext("/vehicle_data", 500);
    expect((await poller().pass(car(), state("online"))).kind).toBe("wait");
    tesla.failNext("/vehicle_data", 401);
    expect(await poller().pass(car(), state("online"))).toMatchObject({ untilMs: 300_000 });
    expect(holder.refreshes).toBe(1);
  });

  it("E34: a 401, an answered pass, a 401: the later one refreshes again", async () => {
    const holder = holders.get("default")!;
    tesla.failNext("/vehicle_data", 401);
    await poller().pass(car(), state("online"));
    expect((await poller().pass(car(), state("online"))).kind).toBe("event");
    tesla.failNext("/vehicle_data", 401);
    expect(await poller().pass(car(), state("online"))).toMatchObject({ untilMs: 5_000 });
    expect(holder.refreshes).toBe(2);
  });
});

describe("other failures", () => {
  it("E31: a timeout waits by the car's situation, with no message", async () => {
    const cases: [Phase, number][] = [
      ["charging", 15_000],
      ["online", 20_000],
      ["asleep", 60_000],
      ["driving", 10_000],
    ];
    for (const [phase, wait] of cases) {
      tesla.failNext(phase === "asleep" ? `/vehicles/${EID}` : "/vehicle_data", 504);
      expect([phase, await poller().pass(car(), state(phase))]).toEqual([phase, { kind: "wait", untilMs: wait }]);
    }
  });

  it("E44: in service (405) waits 60 s with a message", async () => {
    tesla.failNext("/vehicle_data", 405);
    expect(await poller().pass(car(), state("online"))).toEqual({
      kind: "wait",
      untilMs: 60_000,
      error: expect.stringMatching(/service/),
    });
  });

  it("E42: 403 EXCEEDED_LIMIT waits 900 s", async () => {
    tesla.failNext("/vehicle_data", 403, '{"error":"EXCEEDED_LIMIT"}');
    expect(await poller().pass(car(), state("online"))).toMatchObject({ kind: "wait", untilMs: 900_000 });
  });

  it("E41: 429 with no Retry-After waits 300 s, saying so", async () => {
    tesla.failNext("/vehicle_data", 429);
    expect(await poller().pass(car(), state("online"))).toEqual({
      kind: "wait",
      untilMs: 300_000,
      error: expect.stringContaining("300"),
    });
  });

  it("E45: a reading that fails the wire schema is a generic error: per-state wait, counted", async () => {
    vehicle.data = { drive_state: "not an object" };
    const results = [];
    for (let i = 0; i < 3; i++) results.push(await poller().pass(car(), state("charging")));
    expect(results.map((r) => (r.kind === "wait" ? r.untilMs : null))).toEqual([15_000, 15_000, 300_000]);
  });

  it("R32: 408 on a status read waits 60 s with no message", async () => {
    tesla.failNext(`/vehicles/${EID}`, 408);
    expect(await poller().pass(car(), state("asleep"))).toEqual({ kind: "wait", untilMs: 60_000 });
  });
});

describe("breakers", () => {
  it("E28: four 502s on a charging car: 15 s, 15 s, 5 min (tripped), 15 s; never Tesla's text", async () => {
    const waits = [];
    for (let i = 0; i < 4; i++) {
      tesla.failNext("/vehicle_data", 502, '{"error":"upstream secret detail"}');
      const result = await poller().pass(car(), state("charging"));
      if (result.kind !== "wait") throw new Error("expected a wait");
      expect(result.error).toContain("HTTP 502");
      expect(result.error).not.toContain("secret");
      waits.push(result.untilMs);
    }
    expect(waits).toEqual([15_000, 15_000, 300_000, 15_000]);
  });

  it("E29: two errors, a parsed reading, two more: both later errors wait 10 s", async () => {
    const waits = [];
    for (const fail of [true, true, false, true, true]) {
      if (fail) tesla.failNext("/vehicle_data", 502);
      const result = await poller().pass(car(), state("driving"));
      if (result.kind === "wait") waits.push(result.untilMs);
    }
    expect(waits).toEqual([10_000, 10_000, 10_000, 10_000]);
  });

  it("E30: generic errors 11 minutes apart never trip", async () => {
    const waits = [];
    for (let i = 0; i < 5; i++) {
      setSystemTime(new Date(NOW + i * 11 * MIN));
      tesla.failNext("/vehicle_data", 502);
      const result = await poller().pass(car(), state("online"));
      if (result.kind === "wait") waits.push(result.untilMs);
    }
    expect(waits).toEqual(Array(5).fill(20_000));
  });

  it("E43: nine 404s in 20 minutes, a success after the fifth: 60 s ×7, 10 min, 60 s", async () => {
    const waits = [];
    for (let i = 0; i < 10; i++) {
      setSystemTime(new Date(NOW + i * MIN));
      const result = await poller().pass(car({ eid: i === 5 ? EID : 999 }), state("online"));
      if (result.kind === "wait") waits.push(result.untilMs);
    }
    expect(waits).toEqual([60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 60_000, 600_000, 60_000]);
  });

  it("E40: restart forgets the token, the breaker counts and the pending refusal", async () => {
    for (let i = 0; i < 2; i++) {
      tesla.failNext("/vehicle_data", 502);
      await poller().pass(car(), state("online"));
    }
    await poller().restart();
    const waits = [];
    for (let i = 0; i < 3; i++) {
      tesla.failNext("/vehicle_data", 502);
      const result = await poller().pass(car(), state("online"));
      if (result.kind === "wait") waits.push(result.untilMs);
    }
    expect(waits).toEqual([20_000, 20_000, 300_000]);
    expect(holders.get("default")!.asks).toBe(2);

    const holder = holders.get("default")!;
    tesla.failNext("/vehicle_data", 401);
    await poller().pass(car(), state("online"));
    await poller().restart();
    tesla.failNext("/vehicle_data", 401);
    expect(await poller().pass(car(), state("online"))).toMatchObject({ untilMs: 5_000 });
    expect(holder.refreshes).toBe(2);
  });
});

describe("commands", () => {
  it("R40: commands need a token and a Tesla id, and say why not without calling Tesla", async () => {
    expect(await poller().send(car({ eid: null }), { kind: "wake" })).toEqual({
      ok: false,
      reason: expect.any(String),
    });
    holders.get("default")!.signedIn = false;
    expect(await poller().send(car(), { kind: "wake" })).toEqual({
      ok: false,
      reason: expect.stringMatching(/signed in/),
    });
    expect(tesla.calls).toHaveLength(0);
  });

  it("R41: wake calls wake_up once", async () => {
    vehicle.state = "asleep";
    expect(await poller().send(car(), { kind: "wake" })).toEqual({ ok: true });
    expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}/wake_up`]);
  });

  it("E46: a destination to an awake car; to a sleeping one (408); refused with a reason", async () => {
    expect(await poller().send(car(), { kind: "navigate", destination: "Berlin" })).toEqual({ ok: true });
    expect(ownerCalls()).toEqual([`/api/1/vehicles/${EID}/command/navigation_request`]);

    vehicle.state = "asleep";
    expect(await poller().send(car(), { kind: "navigate", destination: "Berlin" })).toEqual({
      ok: false,
      reason: ASLEEP_WAKE_FIRST,
    });
    expect(ownerCalls().some((p) => p.endsWith("/wake_up"))).toBe(false);

    vehicle.state = "online";
    tesla.failNext("/navigation_request", 200, JSON.stringify({ response: { result: false, reason: "no nav data" } }));
    expect(await poller().send(car(), { kind: "navigate", destination: "Berlin" })).toEqual({
      ok: false,
      reason: "no nav data",
    });
  });

  it("R43: a refused token on a command drops the cache and says the tokens are invalid", async () => {
    await poller().pass(car(), state("online"));
    holders.get("default")!.refused = true;
    // The cached token is still good for Tesla here, so revoke it by forcing the answer.
    tesla.failNext("/wake_up", 401);
    expect(await poller().send(car(), { kind: "wake" })).toEqual({ ok: false, reason: TOKENS_INVALID });
    expect(storage.data.has("tesla:token")).toBe(false);
  });

  it("review M2: Tesla's own text reaches neither the owner nor the log", async () => {
    const secret = '{"error":"vehicle 5YJ3E1EA7KF000001 rejected"}';
    const warn = spyOn(console, "warn").mockImplementation(() => {});
    try {
      tesla.failNext("/navigation_request", 500, secret);
      const sent = await poller().send(car(), { kind: "navigate", destination: "Berlin" });
      expect(sent).toEqual({ ok: false, reason: expect.stringContaining("HTTP 500") });
      expect(JSON.stringify(sent)).not.toContain("5YJ3");

      tesla.failNext("/vehicle_data", 502, secret);
      const waited = await poller().pass(car(), state("online"));
      expect(JSON.stringify(waited)).not.toContain("5YJ3");
      expect(JSON.stringify(warn.mock.calls)).not.toContain("5YJ3");
      expect(warn).toHaveBeenCalled();
    } finally {
      warn.mockRestore();
    }
  });

  it("review M4: after the first pass, a pass reads no token from storage and deletes nothing", async () => {
    await poller().pass(car(), state("online"));
    const get = spyOn(storage, "get");
    const del = spyOn(storage, "delete");
    try {
      for (let i = 0; i < 3; i++) expect((await poller().pass(car(), state("online"))).kind).toBe("event");
      expect(get.mock.calls.filter(([key]) => key === "tesla:token")).toHaveLength(0);
      expect(del).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      del.mockRestore();
    }
  });
});

it("repeated vehicle_data refusals after successful status get a pause", async () => {
  tesla.failNext("/vehicle_data", 401);
  expect(await poller().pass(car(), state("falling_asleep"))).toMatchObject({ untilMs: 5000 });
  tesla.failNext("/vehicle_data", 401);
  expect(await poller().pass(car(), state("falling_asleep"))).toMatchObject({ untilMs: 300000 });
  expect(holders.get("default")!.refreshes).toBe(1);
});
