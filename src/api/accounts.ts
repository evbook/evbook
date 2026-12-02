import { Hono } from "hono";
import type { AppEnv } from "../platform/env";
import {
  PROVIDERS,
  isProvider,
  type AccountDto,
  type AccountNotice,
  type Provider,
  type SessionInfo,
} from "@shared/api-types";
import { ACCOUNTS_PAGE, type AccountAdapter, type AccountRow, type AccountShell } from "./accountAdapter";
import { rejectInDemo } from "./demo";
import { pleosAccounts } from "./pleos";
import { skodaAccounts } from "./skoda";
import { teslaAccounts } from "./tesla";
import { volvoAccounts } from "./volvo";

/**
 * Every vehicle account the instance reads through: the Tesla account EVBook
 * always had ("default", connected from the first-run screen), any further
 * Tesla accounts, the Volvo ID, a Škoda's or a Pleos key. What each
 * provider's accounts look like is the provider's to say (accountAdapter.ts,
 * and `<provider>Accounts` in that provider's own file); this file only puts
 * them together.
 */

async function carCounts(env: AppEnv): Promise<Map<string, number>> {
  const rows = await env.DB.prepare("SELECT account, COUNT(*) AS n FROM cars GROUP BY account").all<{
    account: string;
    n: number;
  }>();
  return new Map(rows.results.map((r) => [r.account, r.n]));
}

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
  .get("/accounts", rejectInDemo(), async (c) => {
    return c.json(await listAccounts(c.env));
  })

  /**
   * Forget an account added beside the original ones: sign a further Tesla
   * account out, or drop a Škoda's key. Its cars and their history stay.
   */
  .delete("/accounts/:name", rejectInDemo(), async (c) => {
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
