import { decryptString, encryptString } from "../core/crypto";
import { apiHostFromIssuer, issuerFromAccessToken, teslaIssuer } from "../core/tesla/jwt";
import { refreshTokens } from "../core/tesla/ownerapi";
import type { AppEnv } from "../platform/env";
import type { ActorStorage } from "../platform/ports";
import type { TeslaAuthStatus } from "@shared/api-types";

interface StoredAuth {
  /** Which account this is; absent on tokens stored before there was more than one. */
  account?: string;
  accessEnc: string;
  refreshEnc: string;
  issuer: string;
  expiresAt: number; // epoch ms
  lastRefreshAt: number;
}

const RETRY_DELAY_MS = 5 * 60 * 1000;
const MAX_CONSECUTIVE_FAILURES = 5; // then require a fresh sign-in

/**
 * Singleton actor owning the Tesla token pair — the port of TeslaMate's Api
 * GenServer + ETS cache. Tokens are AES-256-GCM encrypted with ENCRYPTION_KEY;
 * the alarm proactively refreshes at 75% of expires_in. The Node runtime runs
 * one call at a time, but a Durable Object takes the next call while this one
 * awaits Tesla: every car on the account asks for a token, so refreshes are
 * shared (`refresh`) rather than run side by side.
 */
export class AuthActor {
  private refreshing: Promise<StoredAuth | null> | null = null;

  constructor(
    protected readonly storage: ActorStorage,
    protected readonly env: AppEnv,
  ) {}

  /** Validate a pasted token pair by refreshing immediately, then persist it. */
  async signIn(
    accessToken: string,
    refreshToken: string,
    account = "default",
  ): Promise<{ ok: boolean; error?: string }> {
    const issuer = this.env.TESLA_AUTH_ISSUER || issuerFromAccessToken(accessToken);
    const result = await refreshTokens(issuer, refreshToken);
    if (!result.ok) {
      return {
        ok: false,
        error:
          result.error.kind === "unauthorized" ? "Tokens are invalid" : `Token refresh failed (${result.error.kind})`,
      };
    }
    await this.persist(issuer, result.value.access_token, result.value.refresh_token, result.value.expires_in, account);
    await this.storage.put("failures", 0);
    await this.storage.delete("lastError");
    return { ok: true };
  }

  async signOut(): Promise<void> {
    await this.storage.deleteAll();
    await this.storage.deleteAlarm();
  }

  async status(): Promise<TeslaAuthStatus> {
    const auth = await this.storage.get<StoredAuth>("auth");
    const lastError = (await this.storage.get<string>("lastError")) ?? null;
    return {
      signedIn: auth !== undefined,
      expiresAt: auth?.expiresAt ?? null,
      lastRefreshAt: auth?.lastRefreshAt ?? null,
      lastError,
    };
  }

  /** Current access token, refreshing first if it is (nearly) expired. */
  async getAccessToken(): Promise<string | null> {
    return (await this.access())?.token ?? null;
  }

  /**
   * Token, API host and expiry in one call, for a poller that caches the
   * answer. Fetching them separately is two wakes of this actor per poll —
   * and handing out the expiry is what lets the caller stay away until it
   * approaches.
   */
  async getAccessContext(): Promise<{ token: string; apiHost: string; expiresAt: number } | null> {
    const access = await this.access();
    if (!access) return null;
    return { token: access.token, apiHost: this.apiHostOf(access.auth), expiresAt: access.auth.expiresAt };
  }

  /** Owner API host for this account's region. */
  async getApiHost(): Promise<string> {
    if (this.env.TESLA_API_HOST) return this.env.TESLA_API_HOST;
    return this.apiHostOf(await this.storage.get<StoredAuth>("auth"));
  }

  /** The stored pair, refreshed first if its access token is (nearly) expired, and that token in the clear. */
  private async access(): Promise<{ token: string; auth: StoredAuth } | null> {
    let auth = await this.storage.get<StoredAuth>("auth");
    if (!auth) return null;
    if (auth.expiresAt - Date.now() < 60_000) {
      auth = (await this.refresh(auth)) ?? undefined;
      if (!auth) return null;
    }
    return { token: await decryptString(this.env.ENCRYPTION_KEY, auth.accessEnc), auth };
  }

  private apiHostOf(auth: StoredAuth | undefined): string {
    return this.env.TESLA_API_HOST || apiHostFromIssuer(auth?.issuer ?? "");
  }

  /** Called by a route after a Tesla 401: force one refresh attempt. */
  async forceRefresh(): Promise<boolean> {
    const auth = await this.storage.get<StoredAuth>("auth");
    if (!auth) return false;
    return (await this.refresh(auth)) !== null;
  }

  async alarm(): Promise<void> {
    const auth = await this.storage.get<StoredAuth>("auth");
    if (auth) await this.refresh(auth);
  }

  /**
   * One refresh at a time: a caller arriving while one is under way gets its
   * answer, and one that read the pair before another refresh replaced it gets
   * the new pair rather than spending the old refresh token again.
   */
  private refresh(seen: StoredAuth): Promise<StoredAuth | null> {
    this.refreshing ??= this.refreshNow(seen).finally(() => {
      this.refreshing = null;
    });
    return this.refreshing;
  }

  private async refreshNow(seen: StoredAuth): Promise<StoredAuth | null> {
    const auth = await this.storage.get<StoredAuth>("auth");
    if (!auth) return null;
    if (auth.lastRefreshAt !== seen.lastRefreshAt) return auth;
    const refreshToken = await decryptString(this.env.ENCRYPTION_KEY, auth.refreshEnc);
    // Checked again here, not only at sign-in: a pair stored before the issuer
    // was restricted keeps whatever host its token named, and this runs on
    // every refresh from then on.
    const issuer = this.env.TESLA_AUTH_ISSUER || teslaIssuer(auth.issuer);
    const result = await refreshTokens(issuer, refreshToken);
    // While Tesla answered, this actor took other calls (a Durable Object does):
    // a sign-out, or a sign-in with a new pair. What this refresh brings back
    // must undo neither — not by storing its pair, nor by counting its failure
    // against the new one.
    const current = await this.storage.get<StoredAuth>("auth");
    if (!current || current.refreshEnc !== auth.refreshEnc) return current ?? null;
    if (!result.ok) {
      const failures = ((await this.storage.get<number>("failures")) ?? 0) + 1;
      await this.storage.put("failures", failures);
      await this.storage.put("lastError", `refresh failed: ${result.error.kind}`);
      if (failures >= MAX_CONSECUTIVE_FAILURES && result.error.kind === "unauthorized") {
        // Refresh token is dead — stop trying; the UI shows a sign-in banner.
        await this.storage.delete("auth");
        await this.storage.deleteAlarm();
      } else {
        await this.storage.setAlarm(Date.now() + RETRY_DELAY_MS);
      }
      return null;
    }
    await this.storage.put("failures", 0);
    await this.storage.delete("lastError");
    return this.persist(
      issuer,
      result.value.access_token,
      result.value.refresh_token,
      result.value.expires_in,
      auth.account ?? "default",
    );
  }

  private async persist(
    issuer: string,
    accessToken: string,
    refreshToken: string,
    expiresInS: number,
    account: string,
  ): Promise<StoredAuth> {
    const key = this.env.ENCRYPTION_KEY;
    const auth: StoredAuth = {
      account,
      accessEnc: await encryptString(key, accessToken),
      refreshEnc: await encryptString(key, refreshToken),
      issuer,
      expiresAt: Date.now() + expiresInS * 1000,
      lastRefreshAt: Date.now(),
    };
    await this.storage.put("auth", auth);
    await this.storage.setAlarm(Date.now() + expiresInS * 750); // 75% of expires_in
    // Mirror to the database so a full export includes the (encrypted) tokens.
    // The table holds one pair, the original account's; further accounts are
    // not mirrored rather than overwriting it.
    if (account !== "default") return auth;
    await this.env.DB.prepare(
      "INSERT INTO tokens (id, access_enc, refresh_enc, updated_at) VALUES (1, ?, ?, ?) " +
        "ON CONFLICT(id) DO UPDATE SET access_enc = excluded.access_enc, refresh_enc = excluded.refresh_enc, updated_at = excluded.updated_at",
    )
      .bind(auth.accessEnc, auth.refreshEnc, Date.now())
      .run()
      .catch(() => {}); // mirror is best-effort
    return auth;
  }
}
