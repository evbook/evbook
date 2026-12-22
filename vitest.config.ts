import path from "node:path";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cloudflareTest, readD1Migrations } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vitest/config";

const migrations = await readD1Migrations("./migrations");

// The compatibility date is production's, unchanged: a suite run at an older
// date than the deploy would not be testing the runtime the Worker runs on.
// The pool is pinned to a runtime new enough for it; this fails rather than
// quietly lowering the date when wrangler.jsonc moves past it.
// The pool's own miniflare, not whichever the app resolves. Resolved from the
// pool's directory: its exports name no `require` entry to resolve it by.
const poolRequire = createRequire(
  path.resolve(import.meta.dirname, "node_modules/@cloudflare/vitest-plugin/package.json"),
);
const wranglerConfig = readFileSync("./wrangler.jsonc", "utf8");
const { supportedCompatibilityDate } = poolRequire("miniflare") as { supportedCompatibilityDate: string };
const requestedDate = /"compatibility_date": "(\d{4}-\d{2}-\d{2})"/.exec(wranglerConfig)?.[1];
if (!requestedDate) throw new Error("vitest.config.ts: wrangler.jsonc has no compatibility_date");
if (requestedDate > supportedCompatibilityDate) {
  throw new Error(
    `vitest.config.ts: the test runtime supports compatibility dates up to ${supportedCompatibilityDate}, ` +
      `and wrangler.jsonc asks for ${requestedDate}. Update @cloudflare/vitest-plugin.`,
  );
}

export default defineConfig({
  plugins: [
    cloudflareTest({
      wrangler: { configPath: "./wrangler.jsonc" },
      miniflare: {
        // The documents bucket, which wrangler.jsonc leaves out (only a deploy
        // to an account with R2 enabled gets one — cloudflare.config.ts).
        r2Buckets: ["BLOBS"],
        bindings: {
          APP_PASSWORD: "test-password",
          ENCRYPTION_KEY: "test-encryption-key",
          TEST_MIGRATIONS: migrations,
          // Pinned off so a developer's .dev.vars cannot switch the whole
          // suite to auto-login; the tests that need it pass their own env.
          DEV_AUTOLOGIN: "",
          // Not a URL, so a geocoding lookup fails inside fetch without ever
          // opening a socket. Nothing in the suite may reach the real
          // Nominatim, and an unset value would mean exactly that.
          NOMINATIM_HOST: "no-geocoder-in-tests",
          // Same idea for the update check: not a URL, so a check that runs
          // by accident fails inside fetch instead of reaching GitHub. The
          // specs that mean to check stub fetch themselves.
          GITHUB_API_HOST: "no-update-check-in-tests",
          // And for Volvo: specs that talk to it stub fetch and match these hosts.
          VOLVO_API_HOST: "https://volvo-api.test",
          VOLVO_AUTH_ISSUER: "https://volvo-id.test/realms/volvocars",
          VOLVO_LINK_URL: "https://volvo-link.test",
          // An hour: imports must only advance when a spec fires the alarm
          // itself (`runDurableObjectAlarm`). With the production 50 ms the
          // one-day fixture finishes whenever the runner stalls past it, and
          // "cancel a running import" becomes a race it sometimes loses.
          IMPORT_TICK_DELAY_MS: "3600000",
        },
      },
    }),
  ],
  // The same aliases vite.config.ts gives the app build. Type-only imports of
  // @shared used to be erased before anything had to resolve them; the date range
  // picker imports the calendar helpers as values, so the suite needs them too.
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "app"),
      "@shared": path.resolve(import.meta.dirname, "shared"),
    },
  },
  test: {
    // Only the specs that need workerd — D1, Durable Objects, R2 through
    // `cloudflare:test` — run here, and they say so in their name. Every other
    // `*.test.ts` runs under `bun test` (bunfig.toml). Specs live next to the
    // module they cover (see docs/testing.md); `test/` holds only shared support.
    include: ["{src,shared,app}/**/*.workerd.test.ts"],
    exclude: ["e2e/**", "node_modules/**", "dist/**", ".wrangler/**"],
    setupFiles: ["./test/apply-migrations.ts"],
    // Isolated storage cannot stack SQLite-backed Durable Objects, so each
    // suite resets the rows and DO storage it touches instead. That also means
    // test files must not run concurrently against the shared database.
    fileParallelism: false,
  },
});
