import { switchOff } from "./carLogging";
import { Hono } from "hono";
import { randomToken } from "../core/crypto";
import type { AppEnv } from "../platform/env";
import {
  PROVIDERS,
  isProvider,
  type AccountDto,
  type AccountNotice,
  type Provider,
  type SessionInfo,
  type TeslaAccountInput,
} from "@shared/api-types";
import { ACCOUNTS_PAGE, type AccountAdapter, type AccountRow, type AccountShell } from "./accountAdapter";
import { discoverCars, listCars } from "./cars";
import { DEMO_REFUSAL, isDemo } from "./demo";
import { jsonObject, stringField } from "./jsonBody";
import { pleosAccounts } from "./pleos";
import { skodaAccounts } from "./skoda";
import { volvoAccounts } from "./volvo";

/**
 * Every vehicle account the instance reads through: the Tesla account EVBook
 * always had ("default", connected from the first-run screen), any further
 * Tesla accounts, the Volvo ID, and a Škoda's key. Each Tesla account is its
 * own auth actor, named after the account, holding its own encrypted tokens
 * and refresh clock. What each provider's accounts look like is the provider's
 * to say (accountAdapter.ts); this file only puts them together.
 */

async function carCounts(env: AppEnv): Promise<Map<string, number>> {
  const rows = await env.DB.prepare("SELECT account, COUNT(*) AS n FROM cars GROUP BY account").all<{
    account: string;
    n: number;
  }>();
  return new Map(rows.results.map((r) => [r.account, r.n]));
}

/** The Tesla accounts: the original one, which has no row, then any added beside it. */
const teslaAccounts: AccountAdapter = {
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

/** Keyed by `Provider`, so a provider added to the type does not compile until Settings can list it. */
const ACCOUNT_ADAPTERS: Record<Provider, AccountAdapter> = {
  tesla: teslaAccounts,
  volvo: volvoAccounts,
  skoda: skodaAccounts,
  pleos: pleosAccounts,
};

/** Every account, provider by provider in `PROVIDERS` order, each provider's oldest first. */
export async function listAccounts(env: AppEnv): Promise<AccountDto[]> {
  const cars = await carCounts(env);
  const rows = await env.DB.prepare(
    "SELECT name, provider, label FROM accounts ORDER BY created_at, name",
  ).all<AccountRow>();
  const accounts: AccountDto[] = [];
  for (const provider of PROVIDERS) {
    const own = rows.results.filter((row) => row.provider === provider);
    accounts.push(...(await ACCOUNT_ADAPTERS[provider].list(env, own, cars)));
  }
  return accounts;
}

/**
 * What the app shell needs on every page: whether any account can read a car
 * (which decides between the app and the connect screen), and a line for each
 * that has stopped reading.
 */
/**
 * What the shell shows on every page. Each make answers on its own: one whose
 * status cannot be read right now (an actor reset by a deploy, say) adds a
 * notice instead of failing the whole response, which left the owner looking
 * at "unreachable" with their history a click away.
 */
export async function accountsForShell(
  env: AppEnv,
): Promise<{ connected: boolean; notices: AccountNotice[]; session: Partial<SessionInfo> }> {
  const [settled, rows] = await Promise.all([
    Promise.allSettled(PROVIDERS.map((provider) => ACCOUNT_ADAPTERS[provider].shell(env))),
    env.DB.prepare("SELECT (SELECT COUNT(*) FROM accounts) AS accounts, (SELECT COUNT(*) FROM cars) AS cars").first<{
      accounts: number;
      cars: number;
    }>(),
  ]);
  const shells: AccountShell[] = settled.map((result, i) => {
    if (result.status === "fulfilled") return result.value;
    console.warn(`[session] ${PROVIDERS[i]} status failed:`, result.reason);
    return { connected: false, notices: [{ text: "Could not read a car account just now", to: ACCOUNTS_PAGE }] };
  });
  // Two keys refused alike would say the same line twice.
  const seen = new Set<string>();
  const notices = shells
    .flatMap((shell) => shell.notices)
    .filter((notice) => !seen.has(notice.text) && seen.add(notice.text));
  // A make that did not answer may be the one connected: cars on record say
  // the owner got past the first-run screen once.
  const unsure = settled.some((result) => result.status === "rejected") && (rows?.cars ?? 0) > 0;
  return {
    connected: (rows?.accounts ?? 0) > 0 || unsure || shells.some((shell) => shell.connected),
    notices,
    session: Object.assign({}, ...shells.map((shell) => shell.session ?? {})),
  };
}

export const accountRoutes = new Hono<{ Bindings: AppEnv }>()
  .get("/accounts", async (c) => {
    if (isDemo(c.env)) return c.json(DEMO_REFUSAL, 403);
    return c.json(await listAccounts(c.env));
  })

  /**
   * A Tesla account's tokens, checked by refreshing them at once, and its cars
   * registered. Which account they belong to:
   *
   *   - `account` names one EVBook already has, to sign it back in;
   *   - otherwise the original account, while that is not connected;
   *   - otherwise a new one beside it.
   */
  .post("/accounts/tesla", async (c) => {
    if (isDemo(c.env)) return c.json(DEMO_REFUSAL, 403);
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
  })

  /**
   * Forget an account added beside the original ones: sign a further Tesla
   * account out, or drop a Škoda's key. Its cars and their history stay.
   */
  .delete("/accounts/:name", async (c) => {
    if (isDemo(c.env)) return c.json(DEMO_REFUSAL, 403);
    const name = c.req.param("name");
    if (PROVIDERS.some((provider) => ACCOUNT_ADAPTERS[provider].builtIn?.includes(name))) {
      return c.json({ error: "invalid_account", message: "Disconnect this account from its own card" }, 400);
    }
    const row = await c.env.DB.prepare("SELECT provider FROM accounts WHERE name = ?")
      .bind(name)
      .first<{ provider: string }>();
    if (!row) return c.json({ error: "not_found" }, 404);
    // A row whose provider this build does not know has nothing else to forget.
    const adapter = isProvider(row.provider) ? ACCOUNT_ADAPTERS[row.provider] : null;
    if (adapter && !adapter.remove) {
      return c.json({ error: "invalid_account", message: "Disconnect this account from its own card" }, 400);
    }
    await adapter?.remove?.(c.env, name);
    await c.env.DB.prepare("DELETE FROM accounts WHERE name = ?").bind(name).run();
    return c.body(null, 204);
  });
