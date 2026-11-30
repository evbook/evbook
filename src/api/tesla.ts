import { Hono } from "hono";
import { randomToken } from "../core/crypto";
import type { AppEnv } from "../platform/env";
import type { AccountDto, TeslaAccountInput } from "@shared/api-types";
import { ACCOUNTS_PAGE, type AccountAdapter } from "./accountAdapter";
import { switchOff } from "./carLogging";
import { discoverCars, listCars } from "./cars";
import { rejectInDemo } from "./demo";
import { jsonObject, stringField } from "./jsonBody";

/**
 * Connecting a Tesla: tokens the owner pastes (or Token Helper hands over),
 * checked by refreshing them at once, and the cars they can read. Each account
 * is its own auth actor (src/actors/auth.ts), named after the account. The
 * original one, "default", has no row in `accounts` and is the one the
 * first-run screen connects; any further ones are added beside it.
 */

/** The Tesla accounts: the original one, which has no row, then any added beside it. */
export const teslaAccounts: AccountAdapter = {
  async list(env, rows, cars) {
    const all = [{ name: "default", provider: "tesla", label: null }, ...rows];
    return Promise.all(
      all.map(async (row): Promise<AccountDto> => {
        const status = await env.actors.auth(row.name).status();
        return {
          name: row.name,
          provider: "tesla",
          label: row.label,
          signedIn: status.signedIn,
          pending: false,
          lastError: status.lastError,
          cars: cars.get(row.name) ?? 0,
        };
      }),
    );
  },
  async remove(env, name) {
    await env.actors.auth(name).signOut();
    await switchOff(env, "tesla", name);
  },
  builtIn: ["default"],
  async shell(env) {
    const added = await env.DB.prepare("SELECT name FROM accounts WHERE provider = 'tesla'").all<{ name: string }>();
    const names = ["default", ...added.results.map((row) => row.name)];
    const statuses = await Promise.all(names.map((name) => env.actors.auth(name).status()));
    return {
      // The original account has no row: signed in is what connects it.
      connected: statuses[0]!.signedIn,
      session: { tesla: statuses[0]! },
      notices: statuses.flatMap((status) =>
        status.lastError ? [{ text: `Tesla API: ${status.lastError}`, to: ACCOUNTS_PAGE }] : [],
      ),
    };
  },
};

export const teslaRoutes = new Hono<{ Bindings: AppEnv }>()
  /** The original account's tokens, from the first-run screen. */
  .post("/auth/tesla", rejectInDemo(), async (c) => {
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

  /** Sign the original account out; its cars stop logging and keep their history. */
  .delete("/auth/tesla", rejectInDemo(), async (c) => {
    await c.env.actors.auth().signOut();
    await switchOff(c.env, "tesla", "default");
    return c.json({ ok: true });
  })

  /**
   * A Tesla account's tokens, checked by refreshing them at once, and its cars
   * registered. Which account they belong to:
   *
   *   - `account` names one EVBook already has, to sign it back in;
   *   - otherwise the original account, while that is not connected;
   *   - otherwise a new one beside it.
   */
  .post("/accounts/tesla", rejectInDemo(), async (c) => {
    const body: Partial<Record<keyof TeslaAccountInput, unknown>> = await jsonObject(c.req);
    const access = stringField(body, "access");
    const refresh = stringField(body, "refresh");
    if (!access || !refresh) {
      return c.json({ error: "invalid_request", message: "access and refresh tokens are required" }, 400);
    }
    let name: string;
    let added = false;
    if (typeof body.account === "string" && body.account) {
      name = body.account;
      if (name !== "default") {
        const known = await c.env.DB.prepare("SELECT 1 FROM accounts WHERE name = ? AND provider = 'tesla'")
          .bind(name)
          .first();
        if (!known) return c.json({ error: "not_found", message: "No such Tesla account" }, 404);
      }
    } else if ((await c.env.actors.auth().status()).signedIn) {
      name = `tesla-${randomToken(6).toLowerCase()}`;
      added = true;
    } else {
      name = "default";
    }
    const wasSignedIn = !added && (await c.env.actors.auth(name).status()).signedIn;
    const result = await c.env.actors.auth(name).signIn(access.trim(), refresh.trim(), name);
    if (!result.ok) return c.json({ error: "tesla_sign_in_failed", message: result.error }, 422);
    if (added) {
      const label = typeof body.label === "string" && body.label.trim() ? body.label.trim().slice(0, 60) : null;
      await c.env.DB.prepare("INSERT INTO accounts (name, provider, label, created_at) VALUES (?, 'tesla', ?, ?)")
        .bind(name, label, Date.now())
        .run();
    }
    await discoverCars(c.env, name, { restart: true, reconnect: !wasSignedIn });
    return c.json({ ok: true, account: name, cars: await listCars(c.env) });
  });
