import { decryptString, encryptString } from "../core/crypto";
import {
  apiHostFor,
  refreshIssuer,
  requestTokens,
  signInIssuer,
  type TokenFailure,
  type TokenPair,
} from "../core/tesla/token";
import type { AppEnv } from "../platform/env";
import type { ActorStorage, AuthHandle } from "../platform/ports";
import type { TeslaAuthStatus } from "@shared/api-types";

/**
 * The pair as stored under `auth`. This exact shape is what every live install
 * holds and what the previous release reads and writes: keep reading it, and
 * keep writing it, so owners stay signed in across an upgrade and a rollback.
 * `account` is absent on records from before multi-account, and then means
 * "default".
 */
export interface StoredAuth {
  account?: string;
  /** The access token, `encryptString(ENCRYPTION_KEY, …)`. */
  accessEnc: string;
  /** The refresh token, likewise. */
  refreshEnc: string;
  /** The issuer the pair was last refreshed at. */
  issuer: string;
  /** Epoch ms. */
  expiresAt: number;
  /** Epoch ms. */
  lastRefreshAt: number;
}

const AUTH = "auth";
/** Consecutive failed refreshes, any kind (the previous release's key). */
const FAILURES = "failures";
/** Consecutive refusals among them; a transient failure ends the run. */
const REFUSALS = "refusals";
const LAST_ERROR = "lastError";

/** A token context is never handed out with less than this left; the pair is refreshed first. */
export const REFRESH_MARGIN_MS = 60_000;
/** The next proactive refresh, as a share of the access token's lifetime. */
export const REFRESH_AT_SHARE = 0.75;
/** A failed refresh is retried this long after. */
export const RETRY_AFTER_MS = 5 * 60_000;
/** This many refusals in a row and the refresh token is dead: the pair is dropped. */
export const DEAD_AFTER_REFUSALS = 5;

const UNREADABLE = "the stored Tesla tokens cannot be decrypted (ENCRYPTION_KEY changed?); sign in again";

/**
 * Holds one Tesla account's tokens (see `AuthHandle`): signs in by refreshing
 * the pasted pair at once, keeps the pair fresh with an alarm, and hands every
 * car on the account the same access token.
 *
 * At most one token request is in flight: callers that arrive while one is
 * share its outcome, and a refresh token is spent at most once. On Cloudflare
 * other calls run while Tesla answers, so a refresh's answer is applied only
 * when the pair it started from is still the one stored; a sign-out or a new
 * sign-in in the meantime wins.
 */
export class AuthActor implements AuthHandle {
  /** The refresh under way, by the stored `refreshEnc` it started from. */
  #inflight: { basis: string; done: Promise<void> } | null = null;
  /** Bumped by every sign-in and sign-out through this actor; a refresh started in an older epoch has no effect. */
  #epoch = 0;

  constructor(
    protected readonly storage: ActorStorage,
    protected readonly env: AppEnv,
    protected readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  /**
   * Validate a pasted pair by refreshing it at once. The pasted access token
   * is used only for its issuer; the pair Tesla returns is what is stored.
   * On failure nothing changes.
   */
  async signIn(accessToken: string, refreshToken: string, account?: string): Promise<{ ok: boolean; error?: string }> {
    const issuer = signInIssuer(this.env, accessToken);
    const answer = await requestTokens(this.fetchImpl, issuer, refreshToken);
    if (!answer.ok) return { ok: false, error: signInMessage(answer.error) };
    const now = Date.now();
    const record = await this.#seal(answer.value, issuer, account ?? "default", now);
    this.#epoch++;
    await this.#commit(record, answer.value, now);
    return { ok: true };
  }

  /** Forget the pair, the failure record and the alarm. */
  async signOut(): Promise<void> {
    this.#epoch++;
    await this.storage.deleteAll();
    await this.storage.deleteAlarm();
  }

  async status(): Promise<TeslaAuthStatus> {
    const [record, lastError] = await Promise.all([this.#load(), this.storage.get<unknown>(LAST_ERROR)]);
    return {
      signedIn: record !== null,
      expiresAt: record?.expiresAt ?? null,
      lastRefreshAt: record?.lastRefreshAt ?? null,
      lastError: typeof lastError === "string" && lastError ? lastError : null,
    };
  }

  /**
   * The access token in the clear, the account's Owner API host and the
   * token's expiry; null when signed out or no fresh token can be had. A token
   * with less than a minute left is refreshed first.
   */
  async getAccessContext(): Promise<{ token: string; apiHost: string; expiresAt: number } | null> {
    // A call made during a refresh gets that refresh's outcome.
    if (this.#inflight) await this.#inflight.done.catch(() => {});
    let record = await this.#load();
    if (!record) return null;
    if (record.expiresAt - Date.now() < REFRESH_MARGIN_MS) {
      record = await this.#refreshFrom(record);
      if (!record) return null;
    }
    let token: string;
    try {
      token = await decryptString(this.env.ENCRYPTION_KEY, record.accessEnc);
    } catch {
      await this.storage.put(LAST_ERROR, UNREADABLE);
      return null;
    }
    return { token, apiHost: apiHostFor(this.env, record.issuer), expiresAt: record.expiresAt };
  }

  /** Refresh now, whatever the expiry. True when a pair newer than the one refreshed is stored afterwards. */
  async forceRefresh(): Promise<boolean> {
    const record = await this.#load();
    if (!record) return false;
    return (await this.#refreshFrom(record)) !== null;
  }

  /** The proactive refresh or the retry; also an alarm an earlier release armed. */
  async alarm(): Promise<void> {
    const record = await this.#load();
    if (!record) return;
    await this.#refreshFrom(record);
  }

  /**
   * Refresh the pair `basis`, or join the refresh of it already under way.
   * Answers the pair stored afterwards when it is newer than `basis` (this
   * refresh's, or one a sign-in or another refresh stored meanwhile), and
   * null when the refresh failed or nothing is stored.
   */
  async #refreshFrom(basis: StoredAuth): Promise<StoredAuth | null> {
    for (;;) {
      const running = this.#inflight;
      if (running) {
        await running.done.catch(() => {});
        if (running.basis === basis.refreshEnc) return this.#newerThan(basis);
        // That was another pair's refresh. If ours is still the one stored, it is ours to refresh.
        const now = await this.#load();
        if (!now) return null;
        if (now.refreshEnc !== basis.refreshEnc) return now;
        continue;
      }
      const current = await this.#load();
      if (!current) return null;
      // Refreshed or replaced since the caller read it: never spend a refresh token twice.
      if (current.refreshEnc !== basis.refreshEnc) return current;
      if (this.#inflight) continue;
      const done = this.#refresh(current);
      const entry = { basis: current.refreshEnc, done };
      this.#inflight = entry;
      try {
        await done;
      } finally {
        if (this.#inflight === entry) this.#inflight = null;
      }
      return this.#newerThan(basis);
    }
  }

  /** One token request for `basis`, and its outcome stored, unless the stored pair changed meanwhile. */
  async #refresh(basis: StoredAuth): Promise<void> {
    const epoch = this.#epoch;
    let refreshToken: string;
    try {
      refreshToken = await decryptString(this.env.ENCRYPTION_KEY, basis.refreshEnc);
    } catch {
      // Nothing goes to Tesla. Signing in again stores a pair this key can read.
      if (await this.#unchanged(basis, epoch)) {
        await this.storage.put(LAST_ERROR, UNREADABLE);
        await this.storage.deleteAlarm();
      }
      return;
    }
    const issuer = refreshIssuer(this.env, basis.issuer);
    const answer = await requestTokens(this.fetchImpl, issuer, refreshToken);
    const now = Date.now();

    if (answer.ok) {
      const record = await this.#seal(answer.value, issuer, basis.account, now);
      if (!(await this.#unchanged(basis, epoch))) return;
      await this.#commit(record, answer.value, now);
      return;
    }

    const [failures, refusals] = await Promise.all([
      this.storage.get<unknown>(FAILURES),
      this.storage.get<unknown>(REFUSALS),
    ]);
    if (!(await this.#unchanged(basis, epoch))) return;
    const failed = count(failures) + 1;
    const refused = answer.error.kind === "token_refused" ? count(refusals) + 1 : 0;
    if (refused >= DEAD_AFTER_REFUSALS) {
      // The refresh token is dead. The owner is asked to sign in again.
      await this.storage.delete(AUTH);
      await this.storage.put({
        [FAILURES]: failed,
        [REFUSALS]: refused,
        [LAST_ERROR]: `Tesla refused the tokens ${refused} times in a row; sign in again`,
      });
      await this.storage.deleteAlarm();
      return;
    }
    await this.storage.put({ [FAILURES]: failed, [REFUSALS]: refused, [LAST_ERROR]: refreshError(answer.error) });
    await this.storage.setAlarm(now + RETRY_AFTER_MS);
  }

  /** Store a fresh pair: failure record cleared, next refresh armed, database mirror updated. */
  async #commit(record: StoredAuth, pair: TokenPair, now: number): Promise<void> {
    await this.storage.put({ [AUTH]: record, [FAILURES]: 0, [REFUSALS]: 0 });
    await this.storage.delete(LAST_ERROR);
    await this.storage.setAlarm(now + Math.round(pair.expiresIn * 1000 * REFRESH_AT_SHARE));
    await this.#mirror(record, now);
  }

  async #seal(pair: TokenPair, issuer: string, account: string | undefined, now: number): Promise<StoredAuth> {
    const key = this.env.ENCRYPTION_KEY;
    const [accessEnc, refreshEnc] = await Promise.all([
      encryptString(key, pair.accessToken),
      encryptString(key, pair.refreshToken),
    ]);
    return {
      // A record from before multi-account keeps its shape: no `account`.
      ...(account === undefined ? {} : { account }),
      accessEnc,
      refreshEnc,
      issuer,
      expiresAt: now + pair.expiresIn * 1000,
      lastRefreshAt: now,
    };
  }

  /**
   * The default account's pair, mirrored to `tokens` row 1 (a record without
   * an account name is the default account's). Best effort.
   */
  async #mirror(record: StoredAuth, now: number): Promise<void> {
    if ((record.account ?? "default") !== "default") return;
    try {
      await this.env.DB.prepare(
        "INSERT INTO tokens (id, access_enc, refresh_enc, updated_at) VALUES (1, ?, ?, ?) " +
          "ON CONFLICT(id) DO UPDATE SET access_enc = excluded.access_enc, refresh_enc = excluded.refresh_enc, " +
          "updated_at = excluded.updated_at",
      )
        .bind(record.accessEnc, record.refreshEnc, now)
        .run();
    } catch {
      // The actor's storage is the source of truth; the mirror is only a backup.
    }
  }

  /** Whether `basis` is still the stored pair and no sign-in or sign-out went through this actor since `epoch`. */
  async #unchanged(basis: StoredAuth, epoch: number): Promise<boolean> {
    const current = await this.#load();
    return this.#epoch === epoch && current !== null && current.refreshEnc === basis.refreshEnc;
  }

  async #newerThan(basis: StoredAuth): Promise<StoredAuth | null> {
    const current = await this.#load();
    return current && current.refreshEnc !== basis.refreshEnc ? current : null;
  }

  /** The stored pair, or null when none (or what is stored is not a pair). */
  async #load(): Promise<StoredAuth | null> {
    return storedAuth(await this.storage.get<unknown>(AUTH));
  }
}

/** A stored `auth` value read defensively: the two encrypted tokens are required, the rest defaulted. */
export function storedAuth(value: unknown): StoredAuth | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as Record<string, unknown>;
  if (typeof v.accessEnc !== "string" || !v.accessEnc) return null;
  if (typeof v.refreshEnc !== "string" || !v.refreshEnc) return null;
  return {
    ...(typeof v.account === "string" && v.account ? { account: v.account } : {}),
    accessEnc: v.accessEnc,
    refreshEnc: v.refreshEnc,
    // Not a string: `refreshIssuer` and `apiHostFor` fall back to the global ones.
    issuer: typeof v.issuer === "string" ? v.issuer : "",
    // Unknown expiry: refreshed on first use.
    expiresAt: finite(v.expiresAt),
    lastRefreshAt: finite(v.lastRefreshAt),
  };
}

function finite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function count(value: unknown): number {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

/** What the connect screen shows when a sign-in fails: refused, or the check could not be completed. */
export function signInMessage(failure: TokenFailure): string {
  switch (failure.kind) {
    case "token_refused":
      return "Tesla refused these tokens. Get a fresh pair and paste both again.";
    case "timeout":
      return "Could not check the tokens: Tesla did not answer in time. Try again in a moment.";
    case "api_error":
      return failure.status
        ? `Could not check the tokens: Tesla answered with an error (HTTP ${failure.status}). Try again in a moment.`
        : "Could not check the tokens: Tesla could not be reached. Try again in a moment.";
  }
}

/** The last-error text of a failed refresh, shown as "Tesla API: <text>". Never a token or Tesla's body. */
export function refreshError(failure: TokenFailure): string {
  switch (failure.kind) {
    case "token_refused":
      return "Tesla refused the refresh token";
    case "timeout":
      return "token refresh timed out";
    case "api_error":
      return failure.status ? `token refresh failed (HTTP ${failure.status})` : "token refresh failed (network error)";
  }
}
