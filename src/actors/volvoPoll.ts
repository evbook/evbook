import { decryptString, encryptString } from "../core/crypto";
import { withDeadline } from "../core/deadline";
import { VolvoClient, apiOf, type Endpoint, type VolvoApi } from "../core/volvo/api";
import type { VolvoErrorKind } from "../core/volvo/errors";
import { mergeView } from "../core/provider/reading";
import { nextSession, type ChargeSession } from "../core/provider/session";
import { VOLATILE_KEYS, normalize, normalizeDetails, type VolvoView } from "../core/volvo/normalize";
import {
  PACE_MS,
  SETTLE,
  dueEndpoints,
  freshBudget,
  nextDueAt,
  spend,
  take,
  type Budget,
  type Mode,
} from "../core/volvo/pace";
import { maintenanceOf, toVehicleData } from "../core/volvo/vehicleData";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import type { CarSummaryDto } from "@shared/api-types";
import {
  CRON_PERIOD_MS,
  storeSnapshot,
  type DetailsSource,
  type PassResult,
  type PolledCar,
  type ProviderPoller,
  type StoredSnapshot,
} from "./providerPoll";

/**
 * One polling pass for a Volvo car, run by its VehicleActor in place of the
 * Owner API fetch (the `ProviderPoller` seam, providerPoll.ts). It reads
 * whichever endpoints are due, keeps every answer raw in `provider_snapshots`,
 * folds the readings into the car's running view,
 * and hands back a `vehicle_data` payload for the same state machine a Tesla
 * goes through — plus when the next pass is due.
 */

export interface VolvoPollState {
  view: VolvoView;
  lastFetched: Partial<Record<Endpoint, number>>;
  /** The last stored answer per endpoint, so a repeat only moves `checked_at`. */
  stored: Partial<Record<Endpoint, StoredSnapshot>>;
  budget: Budget | null;
  /** An API whose quota ran out, and until when. Only that API waits. */
  quotaUntil: Partial<Record<VolvoApi, number>>;
  /** An endpoint refused for this car (no scope, not on this model): try again after. */
  missingUntil: Partial<Record<Endpoint, number>>;
  /** Rate limited, key refused, sign-in refused: the whole car waits. */
  pausedUntil: number | null;
  /** Nothing will ever be read: a market Volvo does not serve, or an unknown VIN. */
  stopped: { reason: "market" | "not_found"; at: number } | null;
  failure: { kind: VolvoErrorKind | "token"; endpoint: Endpoint | null; at: number } | null;
  mode: Mode;
  /** The charging session under way: energy integrated from the reported power. */
  session: ChargeSession | null;
  readAt: number | null;
}

const STATE_KEY = "volvo";
const AUTH_CACHE_KEY = "volvoAuthCache";
const PAUSE_TOKEN_MS = 5 * 60_000;
const PAUSE_KEY_MS = 60 * 60_000;
const MISSING_MS = 24 * 60 * 60_000;
const STOPPED_RECHECK_MS = 6 * 60 * 60_000;
/** Power samples further apart than this are not joined into energy: the gap is unknown. */
const MAX_INTEGRATION_GAP_MS = 20 * 60_000;

export function initialPollState(): VolvoPollState {
  return {
    view: {},
    lastFetched: {},
    stored: {},
    budget: null,
    quotaUntil: {},
    missingUntil: {},
    pausedUntil: null,
    stopped: null,
    failure: null,
    mode: "parked",
    session: null,
    readAt: null,
  };
}

export function modeOf(view: VolvoView): Mode {
  if (view.engineRunning?.v === true) return "driving";
  if (view.charging?.v === "charging") return "charging";
  return "parked";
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

interface AuthCache {
  tokenEnc: string;
  apiKeyEnc: string;
  apiHost: string;
  expiresAt: number;
}

export class VolvoPoller implements ProviderPoller {
  /** Read on the cron's clock only: never an alarm. */
  readonly minDelayMs = CRON_PERIOD_MS;

  constructor(
    private readonly storage: ActorStorage,
    private readonly env: AppEnv,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  async state(): Promise<VolvoPollState> {
    return { ...initialPollState(), ...((await this.storage.get<VolvoPollState>(STATE_KEY)) ?? {}) };
  }

  /**
   * The owner acted (a new consent, Find cars): forget what made the car stop
   * or pause, and every endpoint's refusal, so the next pass asks again.
   */
  async restart(): Promise<void> {
    const state = await this.state();
    state.stopped = null;
    state.pausedUntil = null;
    state.missingUntil = {};
    state.quotaUntil = {};
    state.failure = null;
    await this.storage.put(STATE_KEY, state);
    await this.forgetAccess();
  }

  async forgetAccess(): Promise<void> {
    await this.storage.delete(AUTH_CACHE_KEY);
  }

  private async access(force = false): Promise<{ token: string; apiKey: string; apiHost: string } | null> {
    const key = this.env.ENCRYPTION_KEY;
    const cached = force ? undefined : await this.storage.get<AuthCache>(AUTH_CACHE_KEY);
    if (cached && cached.expiresAt - Date.now() > 60_000) {
      try {
        return {
          token: await decryptString(key, cached.tokenEnc),
          apiKey: await decryptString(key, cached.apiKeyEnc),
          apiHost: cached.apiHost,
        };
      } catch {
        // The encryption key changed under the cache: ask again.
      }
    }
    const fresh = await this.env.actors.volvo().getAccessContext();
    if (!fresh) {
      await this.storage.delete(AUTH_CACHE_KEY);
      return null;
    }
    await this.storage.put(AUTH_CACHE_KEY, {
      tokenEnc: await encryptString(key, fresh.token),
      apiKeyEnc: await encryptString(key, fresh.apiKey),
      apiHost: fresh.apiHost,
      expiresAt: fresh.expiresAt,
    } satisfies AuthCache);
    return fresh;
  }

  /** How many Volvo cars share the instance's Volvo key, and with it the quota. */
  private async volvoCars(): Promise<number> {
    const row = await this.env.DB.prepare("SELECT COUNT(*) AS n FROM cars WHERE provider = 'volvo'").first<{
      n: number;
    }>();
    return Math.max(1, row?.n ?? 1);
  }

  async pass(car: PolledCar): Promise<PassResult> {
    const { id: carId, vin } = car;
    const volvoCars = await this.volvoCars();
    const now = Date.now();
    const state = await this.state();
    const save = () => this.storage.put(STATE_KEY, state);

    if (state.stopped) {
      return { kind: "wait", untilMs: STOPPED_RECHECK_MS, error: FAILURE_TEXT[state.stopped.reason] };
    }
    if (state.pausedUntil !== null && state.pausedUntil > now) {
      return {
        kind: "wait",
        untilMs: state.pausedUntil - now,
        error: state.failure ? FAILURE_TEXT[state.failure.kind] : "Paused",
      };
    }

    let creds = await this.access();
    if (!creds) {
      state.failure = { kind: "token", endpoint: null, at: now };
      await save();
      return { kind: "wait", untilMs: PAUSE_TOKEN_MS, error: FAILURE_TEXT.token };
    }

    const client = new VolvoClient(creds.apiHost, this.fetchImpl);
    state.budget ??= freshBudget(volvoCars, now);
    const blocked = new Set<Endpoint>();
    for (const [endpoint, until] of Object.entries(state.missingUntil) as [Endpoint, number][]) {
      if (until > now) blocked.add(endpoint);
    }
    const quotaBlocked = (endpoint: Endpoint) => (state.quotaUntil[apiOf(endpoint)] ?? 0) > now;

    const queue = dueEndpoints(state.lastFetched, state.mode, now, blocked);
    const done = new Set<Endpoint>();
    let refreshed = false;
    let readSomething = false;
    /** The battery endpoint answered: the only fresh word on charging power. */
    let readEnergy = false;
    let notFound = 0;
    let refused = 0;
    let egressLogged = false;
    let sawMarket = false;
    /**
     * Why the car as a whole stops for now, part way through. What the pass
     * already read still goes to the state machine and the charge session:
     * stopping here used to drop it, and the energy sample with it.
     */
    let halt: { untilMs: number; error: string } | null = null;

    for (let i = 0; i < queue.length; i++) {
      const endpoint = queue[i]!;
      if (done.has(endpoint)) continue;
      done.add(endpoint);
      const api = apiOf(endpoint);
      if (quotaBlocked(endpoint)) continue;
      if (!take(state.budget, api, volvoCars, now)) continue; // late, not dropped

      const before = client.calls[api];
      let result = await client.get(endpoint, vin, creds);
      if (!result.ok && result.error.kind === "unauthorized" && !refreshed) {
        refreshed = true;
        await this.forgetAccess();
        const ok = await this.env.actors.volvo().forceRefresh();
        const renewed = ok ? await this.access(true) : null;
        if (!renewed) {
          spend(state.budget, api, client.calls[api] - before - 1);
          state.failure = { kind: "unauthorized", endpoint, at: now };
          state.pausedUntil = now + PAUSE_TOKEN_MS;
          halt = { untilMs: PAUSE_TOKEN_MS, error: FAILURE_TEXT.unauthorized };
          break;
        }
        creds = renewed;
        result = await client.get(endpoint, vin, creds);
      }
      spend(state.budget, api, client.calls[api] - before - 1);

      if (result.ok) {
        readSomething = true;
        if (endpoint === "energy-state") readEnergy = true;
        state.lastFetched[endpoint] = now;
        await this.store(carId, state, endpoint, result.value, result.raw, now);
        state.view = mergeView(state.view, normalize(endpoint, result.value));
        if (endpoint === "details") await this.applyDetails(carId, state.view);
        // Once the mode-setting readings are in, a change of mode reads the
        // settling endpoints in this same pass and paces the rest by the new mode.
        if (endpoint === "engine-status" || endpoint === "energy-state") {
          const mode = modeOf(state.view);
          if (mode !== state.mode) {
            state.mode = mode;
            // Not one Volvo already refused: a 403 on location would be asked
            // again on every change of mode, spending quota to be refused.
            const settle = SETTLE.filter((extra) => !blocked.has(extra));
            for (const extra of [...settle, ...dueEndpoints(state.lastFetched, mode, now, blocked)]) {
              if (!done.has(extra) && !queue.includes(extra)) queue.push(extra);
            }
          }
        }
        continue;
      }

      const error = result.error;
      state.failure = { kind: error.kind, endpoint, at: now };
      // Volvo's own words help diagnose a car; the VIN in them (from the URL) does not.
      console.warn(
        `[volvo] car ${carId} ${endpoint}: ${error.kind} (${error.status}) ${error.message.split(vin).join("…")}`,
      );
      if (error.kind === "quota") {
        state.quotaUntil[api] = now + (error.retryInMs ?? PACE_MS.rare);
        continue;
      }
      if (error.kind === "unavailable") continue;
      if (error.kind === "market" && !egressLogged) {
        egressLogged = true;
        console.warn(`[volvo] car ${carId}: calls leave from ${await egress()}`);
      }
      if (error.kind === "forbidden" || error.kind === "not_found" || error.kind === "market") {
        // Not this model, or a scope the grant lacks (location:read can be under
        // review): leave the endpoint alone for a day instead of failing the pass.
        // A car Volvo does not know at all answers this everywhere; that is
        // decided after the pass, from whether anything could be read.
        state.missingUntil[endpoint] = now + MISSING_MS;
        // Volvo has been seen refusing a market on the Energy API alone, so the
        // other APIs still get their chance before the car is given up on.
        refused += 1;
        if (error.kind !== "forbidden") notFound += 1;
        if (error.kind === "market") sawMarket = true;
        continue;
      }
      // The car as a whole waits: rate limit, refused key, refused sign-in.
      const wait =
        error.kind === "rate_limited"
          ? (error.retryInMs ?? 60_000)
          : error.kind === "key_refused"
            ? PAUSE_KEY_MS
            : PAUSE_TOKEN_MS;
      state.pausedUntil = now + wait;
      halt = { untilMs: wait, error: FAILURE_TEXT[error.kind] };
      break;
    }

    if (!halt && !readSomething && notFound > 0 && refused === done.size && state.readAt === null) {
      // Every endpoint asked refused the car, and it has never been read. A 403
      // among them (Location without its scope, on a real car) does not keep a
      // car Volvo will not serve polling for nothing.
      const reason = sawMarket ? "market" : "not_found";
      state.stopped = { reason, at: now };
      await save();
      return { kind: "wait", untilMs: STOPPED_RECHECK_MS, error: FAILURE_TEXT[reason] };
    }
    if (readSomething) {
      state.readAt = now;
      if (state.failure && state.failure.kind !== "quota") state.failure = null;
    }
    state.mode = modeOf(state.view);
    // Only a fresh power reading moves the session on: the last one held over a
    // pass that could not read the battery (its quota spent, Volvo down) is a guess.
    if (readEnergy) {
      state.session = nextSession(state.session, chargeSample(state.view), now, MAX_INTEGRATION_GAP_MS);
    }
    await save();

    if (halt && !readSomething) return { kind: "wait", ...halt };
    if (state.readAt === null) {
      // Nothing has ever been read: there is no snapshot to hand the state machine.
      const error = state.failure ? FAILURE_TEXT[state.failure.kind] : "Waiting for Volvo";
      return { kind: "wait", untilMs: PACE_MS.parked, error };
    }
    const nextAt = Math.max(
      nextDueAt(state.lastFetched, state.mode, now, (endpoint) =>
        Math.max(state.missingUntil[endpoint] ?? 0, state.quotaUntil[apiOf(endpoint)] ?? 0),
      ),
      halt ? now + halt.untilMs : 0,
    );
    if (!readSomething) {
      // Nothing answered this pass: the view is no newer than the last pass's,
      // so there is nothing to hand the state machine. A failure met now is said.
      const error = state.failure?.at === now ? FAILURE_TEXT[state.failure.kind] : undefined;
      return { kind: "wait", untilMs: Math.max(0, nextAt - now), ...(error ? { error } : {}) };
    }
    return {
      kind: "event",
      data: toVehicleData(state.view, { vin, at: now, sessionEnergyKwh: state.session?.energyKwh ?? null }),
      nextAt,
    };
  }

  /** Keep the answer as it came; a repeat of the last one only moves its `checked_at`. */
  private async store(
    carId: number,
    state: VolvoPollState,
    endpoint: Endpoint,
    value: unknown,
    raw: string,
    now: number,
  ): Promise<void> {
    const kept = await storeSnapshot(this.env.DB, {
      carId,
      provider: "volvo",
      endpoint,
      value,
      raw,
      now,
      volatile: VOLATILE_KEYS,
      last: state.stored[endpoint],
    });
    if (kept) state.stored[endpoint] = kept;
  }

  /**
   * Tyres come from Volvo's own warnings, since there are no pressures to
   * judge; the maintenance readings have no place in Tesla's payload; and a
   * spent quota is said even while the rest of the API still answers.
   */
  async summarize(summary: CarSummaryDto): Promise<void> {
    const state = await this.state();
    const tyres = state.view.tyres?.v;
    if (tyres) {
      const byCorner = { fl: tyres.frontLeft, fr: tyres.frontRight, rl: tyres.rearLeft, rr: tyres.rearRight };
      summary.tyres = summary.tyres.map((t) => ({ ...t, status: byCorner[t.corner] ?? "unknown" }));
    }
    summary.maintenance = maintenanceOf(state.view);
    const now = Date.now();
    if (summary.lastError === null && Object.values(state.quotaUntil).some((until) => (until ?? 0) > now)) {
      summary.lastError = FAILURE_TEXT.quota;
    }
  }

  /** What the car is: model and year from `details`, never overwriting a name the owner set. */
  private async applyDetails(carId: number, view: VolvoView): Promise<void> {
    const d = view.details;
    if (!d) return;
    await this.env.DB.prepare(
      "UPDATE cars SET model = COALESCE(?, model), marketing_name = COALESCE(?, marketing_name), " +
        "exterior_color = COALESCE(?, exterior_color), name = COALESCE(name, ?), updated_at = ? WHERE id = ?",
    )
      .bind(
        d.model,
        d.model && d.modelYear ? `${d.model} (${d.modelYear})` : d.model,
        d.colour,
        d.model ? `Volvo ${d.model}` : null,
        Date.now(),
        carId,
      )
      .run();
  }
}

/** What a Volvo's own `details` say about it. */
export const volvoDetails: DetailsSource = {
  endpoint: "details",
  read(raw) {
    const d = normalizeDetails(raw).details;
    if (!d) return null;
    return {
      modelYear: d.modelYear,
      driveType: d.driveType,
      enginePowerKw: d.enginePowerKw,
      batteryCapacityKwh: d.batteryCapacityKwh,
      firstRegistration: d.firstRegistration,
      colour: d.colour,
      seats: d.seats,
      curbWeightKg: d.curbWeightKg,
      grossWeightKg: d.grossWeightKg,
    };
  },
};

/** What the charging session (core/provider/session.ts) is fed from a Volvo's view. */
export function chargeSample(view: VolvoView): { charging: boolean; powerKw: number | null } {
  return { charging: view.charging?.v === "charging", powerKw: view.powerKw?.v ?? null };
}

/**
 * Where this process's calls leave from, as Cloudflare's trace page sees it
 * (data centre and country) — what Volvo judges a market refusal by. Only the
 * location is reported, not the address.
 */
async function egress(): Promise<string> {
  try {
    const text = await withDeadline(5_000, async (signal) => {
      const res = await fetch("https://www.cloudflare.com/cdn-cgi/trace", { signal });
      return res.text();
    });
    const field = (name: string) => new RegExp(`^${name}=(.*)$`, "m").exec(text)?.[1] ?? "?";
    return `colo=${field("colo")} loc=${field("loc")}`;
  } catch {
    return "unknown";
  }
}
