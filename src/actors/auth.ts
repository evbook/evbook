import type { AppEnv } from "../platform/env";
import type { ActorStorage, AuthHandle } from "../platform/ports";
import type { TeslaAuthStatus } from "@shared/api-types";

/** Holds one Tesla account's tokens (see `AuthHandle`). */
export class AuthActor implements AuthHandle {
  constructor(
    protected readonly storage: ActorStorage,
    protected readonly env: AppEnv,
    protected readonly fetchImpl: typeof fetch = (...a) => fetch(...a),
  ) {}

  signIn(_accessToken: string, _refreshToken: string, _account?: string): Promise<{ ok: boolean; error?: string }> {
    throw new Error("clean-room: not implemented");
  }

  signOut(): Promise<void> {
    throw new Error("clean-room: not implemented");
  }

  /**
   * clean-room: reports "not signed in" rather than throwing, because the
   * account list and the app shell ask every Tesla account for its status on
   * every request, whatever make the owner uses.
   */
  async status(): Promise<TeslaAuthStatus> {
    return { signedIn: false, expiresAt: null, lastRefreshAt: null, lastError: null };
  }

  getAccessContext(): Promise<{ token: string; apiHost: string; expiresAt: number } | null> {
    throw new Error("clean-room: not implemented");
  }

  forceRefresh(): Promise<boolean> {
    throw new Error("clean-room: not implemented");
  }

  alarm(): Promise<void> {
    throw new Error("clean-room: not implemented");
  }
}
