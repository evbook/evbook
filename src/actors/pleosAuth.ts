import { decryptString, encryptString } from "../core/crypto";
import { PleosClient } from "../core/pleos/api";
import type { AppEnv } from "../platform/env";
import type { ActorStorage, PleosTokenAnswer } from "../platform/ports";
import { isPleosBrand } from "@shared/api-types";

/**
 * The access token of one Pleos key: the one place it is issued and kept.
 *
 * Pleos gives a personal key one live token at a time: issuing a new token
 * cancels the previous one, which is then refused with HTTP 403. A key covers
 * every car its owner had when it was issued, and each car is its own actor,
 * so if each minted its own token they would cancel each other on every pass
 * (evcc hit exactly this). Hence one instance per key, under the auth actor's
 * runtime (named after the account, `pleos-…`, so no new Durable Object
 * class), which every car on the key asks. A token request already under way
 * is shared, so two cars asking at once get one token. A Durable Object takes
 * other calls while it awaits Pleos, so a key replaced or removed meanwhile
 * (`adopt`, `forget`) moves the generation on, and the request under way then
 * leaves the key and its row alone.
 *
 * Another program reading with the same key (Home Assistant, evcc, Node-RED)
 * cancels EVBook's token the same way, and EVBook cancels its. That cannot be
 * fixed from here; it can be recognised. A car that finds a token refused
 * before its expiry hands it back as `stale`; three such refusals within an
 * hour mean the key is shared, and the key rests for a quarter of an hour
 * rather than joining a token war.
 */

/** Every Pleos account's name starts so: the auth actor instance holding its token is named after it. */
export const PLEOS_ACCOUNT_PREFIX = "pleos-";

const STATE = "pleos:token";
const MIN = 60_000;
/** Get a new token this long before the old one expires. */
const RENEW_MARGIN_MS = 5 * MIN;
/** Refusals of a live token within this window that mean another program holds the key. */
const SHARED_WINDOW_MS = 60 * MIN;
const SHARED_REFUSALS = 3;
const SHARED_PAUSE_MS = 15 * MIN;

interface Stored {
  tokenEnc: string | null;
  expiresAt: number;
  /** When a live token was handed back as refused, within the last hour. */
  refusals: number[];
  pausedUntil: number | null;
}

const EMPTY: Stored = { tokenEnc: null, expiresAt: 0, refusals: [], pausedUntil: null };

interface KeyRow {
  brand: string;
  client_id: string;
  secret_enc: string;
  refused_at: number | null;
}

export class PleosAuthActor {
  private pending: Promise<PleosTokenAnswer> | null = null;
  /** Moved on by `adopt` and `forget`: a request begun before is about a key that is gone. */
  private generation = 0;

  constructor(
    private readonly storage: ActorStorage,
    private readonly env: AppEnv,
    private readonly fetchImpl?: typeof fetch,
  ) {}

  /**
   * A token for the key held under `account`. `stale` is a token the caller
   * just had refused: the one held is then replaced, unless it is already a
   * newer one than that.
   */
  async token(account: string, stale: string | null = null): Promise<PleosTokenAnswer> {
    const now = Date.now();
    const stored = { ...EMPTY, ...((await this.storage.get<Stored>(STATE)) ?? {}) };
    if (stored.pausedUntil !== null && stored.pausedUntil > now) {
      return { ok: false, kind: "key_shared", retryInMs: stored.pausedUntil - now };
    }
    const held = stored.tokenEnc ? await this.decrypt(stored.tokenEnc) : null;
    if (held && stale !== null && stale === held) {
      // The token EVBook holds was refused before it expired: someone else issued a newer one.
      if (stored.expiresAt > now) {
        stored.refusals = [...stored.refusals.filter((t) => t > now - SHARED_WINDOW_MS), now];
        if (stored.refusals.length >= SHARED_REFUSALS) {
          // The refused token goes too: after the rest a new one is issued, not this one handed out again.
          await this.storage.put(STATE, { ...EMPTY, pausedUntil: now + SHARED_PAUSE_MS });
          return { ok: false, kind: "key_shared", retryInMs: SHARED_PAUSE_MS };
        }
      }
      await this.storage.put(STATE, { ...stored, tokenEnc: null, expiresAt: 0 });
    } else if (held && stored.expiresAt - RENEW_MARGIN_MS > now) {
      return { ok: true, token: held };
    }
    if (!this.pending) {
      const pending: Promise<PleosTokenAnswer> = this.mint(account).finally(() => {
        if (this.pending === pending) this.pending = null;
      });
      this.pending = pending;
    }
    return this.pending;
  }

  /** A token the connect route just issued while checking the key: keep it, rather than issue another. */
  async adopt(token: string, expiresAt: number): Promise<void> {
    this.superseded();
    await this.storage.put(STATE, {
      ...EMPTY,
      tokenEnc: await encryptString(this.env.ENCRYPTION_KEY, token),
      expiresAt,
    });
  }

  /** Tokens are issued when asked for, never on a clock: nothing to do. (The Node runtime asks every actor.) */
  async alarm(): Promise<void> {}

  /** The key was replaced or removed: forget its token and any rest. */
  async forget(): Promise<void> {
    this.superseded();
    await this.storage.delete(STATE);
  }

  /** A request under way is no longer shared with new callers, nor allowed to write. */
  private superseded(): void {
    this.generation += 1;
    this.pending = null;
  }

  private async decrypt(enc: string): Promise<string | null> {
    try {
      return await decryptString(this.env.ENCRYPTION_KEY, enc);
    } catch {
      return null;
    }
  }

  private async mint(account: string): Promise<PleosTokenAnswer> {
    const generation = this.generation;
    /** The key was replaced or removed while this request was out: ask afresh instead. */
    const stale = () => generation !== this.generation;
    const key = await this.env.DB.prepare(
      "SELECT brand, client_id, secret_enc, refused_at FROM pleos_keys WHERE account = ?",
    )
      .bind(account)
      .first<KeyRow>();
    if (!key) return { ok: false, kind: "no_key" };
    if (key.refused_at !== null) return { ok: false, kind: "key_refused" };
    const secret = await this.decrypt(key.secret_enc);
    if (secret === null || !isPleosBrand(key.brand)) {
      if (stale()) return this.token(account);
      // The encryption key changed, or the row is not one this build wrote: as good as no key.
      await this.refuse(account, key.secret_enc);
      return { ok: false, kind: "key_refused" };
    }
    const result = await new PleosClient(undefined, this.fetchImpl).token(key.brand, key.client_id, secret);
    if (stale()) return this.token(account);
    if (!result.ok) {
      const { kind, status, code, retryInMs } = result.error;
      console.warn(`[pleos] key ${account}: token refused, ${kind} (${status}${code ? ` / ${code}` : ""})`);
      if (kind === "key_refused") {
        await this.refuse(account, key.secret_enc);
        // A key put in while the refusal was being written is not the one refused.
        if (stale()) return this.token(account);
        await this.forget();
        return { ok: false, kind: "key_refused" };
      }
      return { ok: false, kind: kind === "rate_limited" ? "rate_limited" : "unavailable", retryInMs };
    }
    const stored = { ...EMPTY, ...((await this.storage.get<Stored>(STATE)) ?? {}) };
    await this.storage.put(STATE, {
      ...stored,
      tokenEnc: await encryptString(this.env.ENCRYPTION_KEY, result.value.token),
      expiresAt: result.value.expiresAt,
    });
    return { ok: true, token: result.value.token };
  }

  /** Marks the key that was read refused — not one that has replaced it since. */
  private async refuse(account: string, secretEnc: string): Promise<void> {
    const now = Date.now();
    await this.env.DB.prepare(
      "UPDATE pleos_keys SET refused_at = ?, refused_reason = 'key_refused', updated_at = ? " +
        "WHERE account = ? AND secret_enc = ?",
    )
      .bind(now, now, account, secretEnc)
      .run();
  }
}
