import { decryptString, encryptString } from "../core/crypto";
import { readPolicy } from "../core/machine/machine";
import { situationOf, type Situation } from "../core/machine/state";
import { OwnerApi, type TeslaFailure } from "../core/tesla/ownerapi";
import { parseVehicleData } from "../core/tesla/wire";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import type { CarSummaryDto } from "@shared/api-types";
import type { CarCommand, CommandResult, MachineState, PassResult, PolledCar, ProviderPoller } from "./providerPoll";

/**
 * Reads a Tesla through the Owner API (see `ProviderPoller`;
 * clean-room-specs/M6 R18–R43). What a pass may read is the state machine's
 * call (`readPolicy`): a car not known to be awake is only ever asked whether
 * it is awake, which never wakes it, before anything else. Every vendor
 * failure becomes a `wait`.
 */

const SECOND = 1_000;
const MINUTE = 60 * SECOND;

/** Storage keys in the car actor's storage, shared with the runtime. */
const TOKEN_CACHE_KEY = "tesla:token";
/** Set when a 401 was answered with a forced refresh and no pass has been answered since. */
/**
 * The pending-refusal mark and both breakers' counts, in one value (`Flags`):
 * read once per object, and written only when one of them changes, so a
 * sleeping car's pass costs no storage write (clean-room-specs/_AMENDMENTS-5 E2).
 */
const FLAGS_KEY = "tesla:flags";

/** A cached token is reused only while fetched this recently… */
const TOKEN_MAX_AGE_MS = 15 * MINUTE;
/** …and with more than this left before it expires (R23). */
const TOKEN_MIN_LEFT_MS = 5 * MINUTE;

const SIGNED_OUT_WAIT_MS = 5 * MINUTE;
const NO_EID_WAIT_MS = 10 * MINUTE;
const REFRESHED_WAIT_MS = 5 * SECOND;
const REFUSED_WAIT_MS = 5 * MINUTE;
const NOT_FOUND_WAIT_MS = 60 * SECOND;
const IN_SERVICE_WAIT_MS = 60 * SECOND;
const UNAVAILABLE_WAIT_MS = 60 * SECOND;

/** The circuit breakers (R35, R36): trips on the `limit`th count within `windowMs` of the first. */
const BREAKERS = {
  api: { key: "api", limit: 3, windowMs: 10 * MINUTE, pauseMs: 5 * MINUTE },
  notFound: { key: "notFound", limit: 8, windowMs: 20 * MINUTE, pauseMs: 10 * MINUTE },
} as const;

/** The retry after a timeout or a generic error, by the car's situation before the pass (M6 R26 note). */
const RETRY_BY_SITUATION: Record<Situation, number> = {
  driving: 10 * SECOND,
  charging: 15 * SECOND,
  online: 20 * SECOND,
  asleep: 60 * SECOND,
  offline: 60 * SECOND,
  other: 60 * SECOND,
};

/** Documented in skills/evbook-deploy/SKILL.md; keep the two in step. */
export const TOKENS_INVALID = "Tesla tokens are invalid";
export const SIGNED_OUT = "The Tesla account is not signed in";
export const NO_TESLA_ID = "This car has no Tesla id";
export const NOT_ON_ACCOUNT = "This car is not on this Tesla account";
export const IN_SERVICE = "The car is in service";
/** Asserted by the kept src/do/vehicle.workerd.test.ts. */
export const ASLEEP_WAKE_FIRST = "Car is asleep — wake it first";

interface TokenCache {
  account: string;
  fetchedAt: number;
  expiresAt: number;
  tokenEnc: string;
  apiHostEnc: string;
}

interface Flags {
  refreshPending?: boolean;
  api?: BreakerCount;
  notFound?: BreakerCount;
}

interface BreakerCount {
  count: number;
  /** When the window opened: the first error counted in it. */
  since: number;
}

interface Access {
  token: string;
  apiHost: string;
}

/**
 * What a car actor's Tesla poller keeps in memory between passes (review M4).
 * Pollers are built per pass, so it hangs off the actor's storage. Lost on
 * eviction, which only costs one storage read and one decryption.
 */
interface InMemory {
  /** The decrypted token cache, with what decides whether it may be reused. */
  token: (Access & { account: string; fetchedAt: number; expiresAt: number; key: string }) | null;
  /** The flags as stored, once read; undefined before. */
  flags: Flags | undefined;
  /** Whether the token cache key is known to be absent. */
  tokenAbsent: boolean;
}
const inMemory = new WeakMap<ActorStorage, InMemory>();

type ProbeState = "online" | "asleep" | "offline";

/** R19: anything but `online` and `asleep` (`offline`, `waking`, missing, unknown text) is offline. */
export function probeState(state: string | null | undefined): ProbeState {
  return state === "online" ? "online" : state === "asleep" ? "asleep" : "offline";
}

/** A short fixed word for a generic failure: never Tesla's own text (R33). */
function failureWord(error: Extract<TeslaFailure, { kind: "api_error" }> | null): string {
  if (!error) return "unreadable answer";
  if (error.status === null) return "network";
  if (error.status >= 200 && error.status < 300) return "unreadable answer";
  return `HTTP ${error.status}`;
}

export class TeslaPoller implements ProviderPoller {
  constructor(
    private readonly storage: ActorStorage,
    private readonly env: AppEnv,
  ) {}

  /** Zero: the drive loop polls every 2.5 s on the alarm (R22). */
  get minDelayMs(): number {
    return 0;
  }

  async pass(car: PolledCar, state: MachineState): Promise<PassResult> {
    const situation = situationOf(state);
    if (!car.eid) return { kind: "wait", untilMs: NO_EID_WAIT_MS, error: NO_TESLA_ID };
    const access = await this.access(car.account);
    if (!access) return { kind: "wait", untilMs: SIGNED_OUT_WAIT_MS, error: SIGNED_OUT };

    const api = new OwnerApi(access.apiHost);
    const policy = readPolicy(state, Date.now());

    if (policy === "full") {
      const data = await api.vehicleData(access.token, car.eid);
      if (data.ok) return this.reading(data.value, situation);
      if (data.error.kind !== "unavailable") return this.failure(data.error, car, situation);
      // R18: unavailable — see what a status read says instead.
      const status = await api.vehicleState(access.token, car.eid);
      if (!status.ok) return this.failure(status.error, car, situation);
      await this.answered(true);
      return { kind: "probe", state: probeState(status.value.state) };
    }

    const status = await api.vehicleState(access.token, car.eid);
    if (!status.ok) return this.failure(status.error, car, situation);
    const probe = probeState(status.value.state);
    // The full reading only after an online status read, and only where allowed (R11).
    if (probe !== "online" || policy === "status-only") {
      await this.answered(true);
      return { kind: "probe", state: probe };
    }

    const data = await api.vehicleData(access.token, car.eid);
    if (data.ok) return this.reading(data.value, situation);
    // It said online but will not answer for data: treat the pass as asleep (M5 R11).
    if (data.error.kind === "unavailable") {
      await this.answered(true);
      return { kind: "probe", state: "asleep" };
    }
    return this.failure(data.error, car, situation);
  }

  async restart(): Promise<void> {
    this.memory.token = null;
    await this.storage.delete([TOKEN_CACHE_KEY, FLAGS_KEY]);
    this.memory.flags = {};
    this.memory.tokenAbsent = true;
  }

  private get memory(): InMemory {
    let memory = inMemory.get(this.storage);
    if (!memory) {
      memory = { token: null, flags: undefined, tokenAbsent: false };
      inMemory.set(this.storage, memory);
    }
    return memory;
  }

  private async flags(): Promise<Flags> {
    this.memory.flags ??= (await this.storage.get<Flags>(FLAGS_KEY)) ?? {};
    return this.memory.flags;
  }

  /** Store the flags if they changed: deleted when none is set, never deleted twice. */
  private async setFlags(next: Flags): Promise<void> {
    const before = await this.flags();
    const clean: Flags = {};
    if (next.refreshPending) clean.refreshPending = true;
    if (next.api) clean.api = next.api;
    if (next.notFound) clean.notFound = next.notFound;
    if (JSON.stringify(clean) === JSON.stringify(before)) return;
    if (Object.keys(clean).length === 0) await this.storage.delete(FLAGS_KEY);
    else await this.storage.put(FLAGS_KEY, clean);
    this.memory.flags = clean;
  }

  /** Drop the cached token, in storage and in memory (R25). */
  private async forgetToken(): Promise<void> {
    this.memory.token = null;
    if (this.memory.tokenAbsent) return;
    await this.storage.delete(TOKEN_CACHE_KEY);
    this.memory.tokenAbsent = true;
  }

  /** The summary is built from Tesla's own reading; nothing to add (R39). */
  async summarize(_summary: CarSummaryDto): Promise<void> {}

  async send(car: PolledCar, command: CarCommand): Promise<CommandResult> {
    if (!car.eid) return { ok: false, reason: NO_TESLA_ID };
    const access = await this.access(car.account);
    if (!access) return { ok: false, reason: SIGNED_OUT };
    const api = new OwnerApi(access.apiHost);

    if (command.kind === "wake") {
      const woken = await api.wake(access.token, car.eid);
      return woken.ok ? { ok: true } : this.commandFailure(woken.error, "wake");
    }

    const shared = await api.shareDestination(access.token, car.eid, command.destination);
    if (!shared.ok) return this.commandFailure(shared.error, "navigate");
    if (shared.value.result === false) {
      return { ok: false, reason: shared.value.reason?.trim() || "The car refused the destination" };
    }
    return { ok: true };
  }

  // ---- passes ----

  /** A full reading arrived: parse it with the kept wire schema (R20). */
  private async reading(raw: Record<string, unknown>, situation: Situation): Promise<PassResult> {
    const data = parseVehicleData(raw);
    if (!data) {
      // Answered, but unreadable: a generic error (R20, R33).
      await this.answered(false);
      return this.apiError(null, situation);
    }
    await this.answered(true);
    return { kind: "event", data };
  }

  /**
   * Tesla answered (R22): any pending refusal is over. A status read or a
   * parsed reading also empties the API-error breaker.
   */
  private async answered(success: boolean): Promise<void> {
    const flags = await this.flags();
    await this.setFlags({ ...flags, refreshPending: false, api: success ? undefined : flags.api });
  }

  private async failure(error: TeslaFailure, car: PolledCar, situation: Situation): Promise<PassResult> {
    switch (error.kind) {
      case "token_refused":
        return this.tokenRefused(car);
      case "rate_limited":
      case "account_limit":
        return {
          kind: "wait",
          untilMs: error.waitSeconds * SECOND,
          error: `Tesla rate-limited the account; waiting ${error.waitSeconds} s`,
        };
      case "not_found": {
        const tripped = await this.count(BREAKERS.notFound);
        return {
          kind: "wait",
          untilMs: tripped ? BREAKERS.notFound.pauseMs : NOT_FOUND_WAIT_MS,
          error: NOT_ON_ACCOUNT,
        };
      }
      case "in_service":
        return { kind: "wait", untilMs: IN_SERVICE_WAIT_MS, error: IN_SERVICE };
      case "unavailable":
        // Routine: the card keeps what it showed (R32).
        return { kind: "wait", untilMs: UNAVAILABLE_WAIT_MS };
      case "timeout":
        return { kind: "wait", untilMs: RETRY_BY_SITUATION[situation] };
      case "api_error":
        return this.apiError(error, situation);
    }
  }

  /** R26–R28: one forced refresh per refusal, and a pause if the fresh token is refused too. */
  private async tokenRefused(car: PolledCar): Promise<PassResult> {
    await this.forgetToken();
    const flags = await this.flags();
    if (flags.refreshPending) {
      await this.setFlags({ ...flags, refreshPending: false });
      return { kind: "wait", untilMs: REFUSED_WAIT_MS, error: "Tesla refuses this account's tokens" };
    }
    const refreshed = await this.env.actors.auth(car.account).forceRefresh();
    if (!refreshed) return { kind: "wait", untilMs: REFUSED_WAIT_MS, error: TOKENS_INVALID };
    await this.setFlags({ ...(await this.flags()), refreshPending: true });
    return {
      kind: "wait",
      untilMs: REFRESHED_WAIT_MS,
      error: "Tesla refused the access token; it was refreshed and the call will be retried",
    };
  }

  /**
   * R33: named by a fixed word on the card and in the log, never with Tesla's
   * own text, which can echo the VIN (docs/providers.md, review M2); counts
   * towards the breaker.
   */
  private async apiError(
    error: Extract<TeslaFailure, { kind: "api_error" }> | null,
    situation: Situation,
  ): Promise<PassResult> {
    console.warn(`tesla: API error (${failureWord(error)})`);
    const tripped = await this.count(BREAKERS.api);
    return {
      kind: "wait",
      untilMs: tripped ? BREAKERS.api.pauseMs : RETRY_BY_SITUATION[situation],
      error: `Tesla's API failed (${failureWord(error)})`,
    };
  }

  /**
   * Count one failure towards a breaker. Its window opens at the first counted
   * failure; one more than the window later opens a new window. Returns
   * whether this one tripped it, which also empties the count (R35, R36).
   */
  private async count(breaker: (typeof BREAKERS)[keyof typeof BREAKERS]): Promise<boolean> {
    const now = Date.now();
    const flags = await this.flags();
    const stored = flags[breaker.key];
    const current =
      stored &&
      typeof stored.count === "number" &&
      typeof stored.since === "number" &&
      now - stored.since <= breaker.windowMs
        ? { count: stored.count + 1, since: stored.since }
        : { count: 1, since: now };
    if (current.count >= breaker.limit) {
      await this.setFlags({ ...flags, [breaker.key]: undefined });
      return true;
    }
    await this.setFlags({ ...flags, [breaker.key]: current });
    return false;
  }

  /** R43: a command's failure as a short card text. */
  private async commandFailure(error: TeslaFailure, command: "wake" | "navigate"): Promise<CommandResult> {
    switch (error.kind) {
      case "token_refused":
        await this.forgetToken();
        return { ok: false, reason: TOKENS_INVALID };
      case "not_found":
        return { ok: false, reason: NOT_ON_ACCOUNT };
      case "in_service":
        return { ok: false, reason: IN_SERVICE };
      case "unavailable":
        return { ok: false, reason: command === "navigate" ? ASLEEP_WAKE_FIRST : "The car could not be reached" };
      case "rate_limited":
      case "account_limit":
        return { ok: false, reason: "Tesla is rate-limiting the account; try again later" };
      case "timeout":
        return { ok: false, reason: "Tesla did not answer" };
      case "api_error":
        // R43 allows Tesla's message here; the repository's rule does not (review M2).
        return { ok: false, reason: `Tesla's API failed (${failureWord(error)})` };
    }
  }

  // ---- the access token (R23–R25) ----

  /** The account's token and API host, from this actor's cache while it is fresh, else from the token holder. */
  private async access(account: string): Promise<Access | null> {
    const key = this.env.ENCRYPTION_KEY;
    const now = Date.now();
    const reusable = (c: { account: string; fetchedAt: number; expiresAt: number }) =>
      c.account === account && now - c.fetchedAt < TOKEN_MAX_AGE_MS && c.expiresAt - now > TOKEN_MIN_LEFT_MS;
    // In memory first: no storage read and no decryption on a 2.5 s loop (review M4).
    const remembered = this.memory.token;
    if (remembered && remembered.key === key && reusable(remembered)) {
      return { token: remembered.token, apiHost: remembered.apiHost };
    }
    const cached = await this.storage.get<TokenCache>(TOKEN_CACHE_KEY);
    if (cached && reusable(cached)) {
      try {
        const access = {
          token: await decryptString(key, cached.tokenEnc),
          apiHost: await decryptString(key, cached.apiHostEnc),
        };
        this.memory.token = { ...access, account, fetchedAt: cached.fetchedAt, expiresAt: cached.expiresAt, key };
        return access;
      } catch {
        // The encryption key changed under the cache: ask the holder again.
      }
    }

    const fresh = await this.env.actors.auth(account).getAccessContext();
    if (!fresh) {
      await this.forgetToken();
      return null;
    }
    this.memory.token = {
      token: fresh.token,
      apiHost: fresh.apiHost,
      account,
      fetchedAt: now,
      expiresAt: fresh.expiresAt,
      key,
    };
    this.memory.tokenAbsent = false;
    await this.storage.put(TOKEN_CACHE_KEY, {
      account,
      fetchedAt: now,
      expiresAt: fresh.expiresAt,
      tokenEnc: await encryptString(key, fresh.token),
      apiHostEnc: await encryptString(key, fresh.apiHost),
    } satisfies TokenCache);
    return { token: fresh.token, apiHost: fresh.apiHost };
  }
}
