import { Hono, type Context } from "hono";
import { deleteCookie, setCookie } from "hono/cookie";
import { safeEqual, signSession } from "../core/crypto";
import { beginLogin, clientKey, loginSucceeded, retryAfterSeconds } from "../core/loginThrottle";
import type { AppConfig, AppEnv } from "../platform/env";
import { switchOff } from "./carLogging";
import { discoverCars, listCars } from "./cars";
import { DEMO_REFUSAL, isDemo } from "./demo";
import { jsonObject, stringField } from "./jsonBody";

export const SESSION_COOKIE = "evbook_session";
const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

/**
 * Local development convenience: treat the request as signed in so `wrangler dev`
 * never shows the password screen. Gated on purpose — `DEV_AUTOLOGIN` is empty
 * in wrangler.jsonc and only ever set in .dev.vars (gitignored, never
 * deployed), and the request must also be for a loopback host.
 *
 * The host is only the request's own word: on Node, which builds the URL from
 * the `Host` header, any caller on the network could name localhost. So where
 * the runtime knows the socket's address (`peerAddress`), that has to be a
 * loopback one too, and a server reached through a proxy or a published port
 * still asks for the password.
 */
export function isDevAutoLogin(
  env: Pick<AppConfig, "DEV_AUTOLOGIN"> & Partial<Pick<AppEnv, "peerAddress">>,
  req: Request,
): boolean {
  if (env.DEV_AUTOLOGIN !== "true") return false;
  if (!LOOPBACK_HOSTS.has(new URL(req.url).hostname)) return false;
  return env.peerAddress === undefined || isLoopback(env.peerAddress(req));
}

function isLoopback(address: string | undefined): boolean {
  if (!address) return false;
  const v4 = address.startsWith("::ffff:") ? address.slice(7) : address;
  return v4.startsWith("127.") || address === "::1";
}

/** A locked address: when it may try again, in whole seconds, in the header and the body alike. */
function tooManyAttempts(c: Context, retryAfterMs: number) {
  const retryAfter = retryAfterSeconds(retryAfterMs);
  c.header("Retry-After", String(retryAfter));
  return c.json({ error: "too_many_attempts", retryAfter }, 429);
}

export const authRoutes = new Hono<{ Bindings: AppEnv }>()
  .post("/auth/login", async (c) => {
    if (!c.env.APP_PASSWORD || !c.env.ENCRYPTION_KEY) {
      return c.json({ error: "setup_required", message: "APP_PASSWORD / ENCRYPTION_KEY secrets are not set" }, 503);
    }
    const client = clientKey(c.env.clientAddress(c.req.raw));
    const attempt = await beginLogin(c.env.DB, client, Date.now());
    if (attempt.kind === "locked") return tooManyAttempts(c, attempt.retryAfterMs);
    if (attempt.waitMs > 0) await new Promise((resolve) => setTimeout(resolve, attempt.waitMs));
    const password = stringField(await jsonObject(c.req), "password");
    if (!password || !(await safeEqual(password, c.env.APP_PASSWORD))) {
      if (attempt.lockedUntil !== null) return tooManyAttempts(c, attempt.lockedUntil - Date.now());
      return c.json({ error: "invalid_password" }, 401);
    }
    await loginSucceeded(c.env.DB, client);
    const expiresAt = Date.now() + SESSION_TTL_MS;
    setCookie(c, SESSION_COOKIE, await signSession(c.env.ENCRYPTION_KEY, c.env.APP_PASSWORD, expiresAt), {
      httpOnly: true,
      secure: true,
      sameSite: "Lax",
      path: "/",
      maxAge: SESSION_TTL_MS / 1000,
    });
    return c.json({ ok: true });
  })

  .delete("/auth/logout", (c) => {
    deleteCookie(c, SESSION_COOKIE, { path: "/" });
    return c.json({ ok: true });
  })

  .post("/auth/tesla", async (c) => {
    if (isDemo(c.env)) return c.json(DEMO_REFUSAL, 403);
    const body = await jsonObject(c.req);
    const access = stringField(body, "access");
    const refresh = stringField(body, "refresh");
    if (!access || !refresh) {
      return c.json({ error: "invalid_request", message: "access and refresh tokens are required" }, 400);
    }
    const wasSignedIn = (await c.env.actors.auth().status()).signedIn;
    const result = await c.env.actors.auth().signIn(access.trim(), refresh.trim());
    if (!result.ok) return c.json({ error: "tesla_sign_in_failed", message: result.error }, 422);
    await discoverCars(c.env, "default", { restart: true, reconnect: !wasSignedIn });
    return c.json({ ok: true, cars: await listCars(c.env) });
  })

  .delete("/auth/tesla", async (c) => {
    if (isDemo(c.env)) return c.json(DEMO_REFUSAL, 403);
    await c.env.actors.auth().signOut();
    await switchOff(c.env, "tesla", "default");
    return c.json({ ok: true });
  });
