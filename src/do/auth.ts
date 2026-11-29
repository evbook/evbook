import { DurableObject } from "cloudflare:workers";
import { AuthActor } from "../actors/auth";
import { PleosAuthActor } from "../actors/pleosAuth";
import { VolvoAuthActor } from "../actors/volvoAuth";
import type { VolvoCredentialsInput } from "@shared/api-types";
import { toAppEnv } from "../platform/cloudflare/env";

/**
 * Cloudflare shell around `AuthActor`: the class the AUTH_DO binding names,
 * one delegating method per RPC. The actor body lives in src/actors/auth.ts
 * and knows nothing about Durable Objects — `ctx.storage` satisfies its
 * `ActorStorage` port as-is, alarm included.
 */
export class AuthDO extends DurableObject<Env> {
  // Each made on first use: an instance only ever receives one family of
  // calls. JS-private, so none of it is part of the RPC surface.
  #made: { auth?: AuthActor; volvo?: VolvoAuthActor; pleos?: PleosAuthActor } = {};

  get #auth(): AuthActor {
    return (this.#made.auth ??= new AuthActor(this.ctx.storage, toAppEnv(this.env)));
  }

  /**
   * The Volvo connection lives on this same class under the instance name
   * "volvo" (cfActors), so it needed no Durable Object class — and no Cloudflare
   * migration — of its own. The alarm asks the Volvo actor whether this
   * instance is its.
   */
  get #volvo(): VolvoAuthActor {
    return (this.#made.volvo ??= new VolvoAuthActor(this.ctx.storage, toAppEnv(this.env)));
  }

  /**
   * A Pleos key's token holder, likewise on this class, one instance per key
   * under the key's account name (`pleos-…`). It sets no alarm.
   */
  get #pleos(): PleosAuthActor {
    return (this.#made.pleos ??= new PleosAuthActor(this.ctx.storage, toAppEnv(this.env)));
  }

  signIn(accessToken: string, refreshToken: string, account?: string) {
    return this.#auth.signIn(accessToken, refreshToken, account);
  }

  signOut() {
    return this.#auth.signOut();
  }

  status() {
    return this.#auth.status();
  }

  getAccessToken() {
    return this.#auth.getAccessToken();
  }

  getAccessContext() {
    return this.#auth.getAccessContext();
  }

  getApiHost() {
    return this.#auth.getApiHost();
  }

  forceRefresh() {
    return this.#auth.forceRefresh();
  }

  volvoStatus() {
    return this.#volvo.status();
  }

  volvoSetCredentials(input: VolvoCredentialsInput) {
    return this.#volvo.setCredentials(input);
  }

  volvoClearCredentials() {
    return this.#volvo.clearCredentials();
  }

  volvoBeginAuthorization(redirectUri: string) {
    return this.#volvo.beginAuthorization(redirectUri);
  }

  volvoCompleteAuthorization(state: string, code: string) {
    return this.#volvo.completeAuthorization(state, code);
  }

  volvoGetAccessContext() {
    return this.#volvo.getAccessContext();
  }

  volvoForceRefresh() {
    return this.#volvo.forceRefresh();
  }

  volvoDisconnect() {
    return this.#volvo.disconnect();
  }

  pleosToken(account: string, stale?: string | null) {
    return this.#pleos.token(account, stale);
  }

  pleosAdopt(token: string, expiresAt: number) {
    return this.#pleos.adopt(token, expiresAt);
  }

  pleosForget() {
    return this.#pleos.forget();
  }

  override async alarm() {
    if (await this.#volvo.owns()) return this.#volvo.alarm();
    return this.#auth.alarm();
  }
}
