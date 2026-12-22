# Testing

Three layers. The first two both live next to the code; the file name says
which runner owns a spec.

| Layer | Runner | Lives | Command |
|---|---|---|---|
| Unit + Node runtime integration | `bun test` — pure logic, the app's stores, and the Node runtime's server assembly, actor runtime and migrations (`node:sqlite`) | **next to the code it covers**, `*.test.ts` | `bun test` |
| Worker integration | Vitest on `@cloudflare/vitest-plugin` — real workerd, real D1, real migrations, Durable Objects | **next to the code it covers**, `*.workerd.test.ts` | `bun run test:workerd` |
| User stories in a browser | Playwright against the whole local stack, the Node runtime's server running on Bun | `e2e/stories/<category>/<story>/`, `*.spec.ts` | `bun run e2e` |

```bash
bun run test           # layout, names, Worker-config and migration checks, bun test, then the workerd suite
bun run test:bun       # just the bun half, one worker per core — a few seconds
bun test <file>        # one spec, or --watch while working on it
bun run test:workerd   # just the workerd half
bun run lint           # correctness rules (no style rules); see [lint] in bunfig.toml
bun run format         # bun fmt; `format:check` is what CI runs
bun run test:layout    # just the layout rule below
bun run test:names     # no file names a project EVBook must not name (scripts/check-names.mjs)
bun run test:cf-config # cloudflare.config.ts and wrangler.jsonc agree (docs/cloudflare-cli.md)
bun run test:npm-compat # package-lock.json agrees with bun.lock (docs/development.md#dependencies)
bun run typecheck      # bun check: app, worker, node runtime, e2e and tooling sources
bun run e2e            # the user stories, both viewports
```

Note `bun run test` and `bun test` differ: the first is the package script
(everything), the second is Bun's runner (the `*.test.ts` half only).

## Which runner

A spec that needs workerd — anything that imports `cloudflare:test` to reach D1,
a Durable Object, R2 or `SELF.fetch` on the real Worker, directly or through
`test/db.ts`, `test/http.ts` or `test/seed.ts` — is named `<module>.workerd.test.ts`
and imports from `vitest`. Everything else is `<module>.test.ts` and imports from
`bun:test`. bunfig.toml keeps `bun test` off the workerd specs, and
vitest.config.ts collects nothing else.

Prefer a bun spec: the whole bun half runs in a few seconds, the workerd half
in over a minute. Reach for workerd when the behaviour lives in SQL, routing or a
Durable Object, not to test a pure function that happens to be called from one.

### Why Vitest is here at all

Vitest is a test-only devDependency, and it has exactly one job. The only way to
run specs inside workerd, the Cloudflare Workers runtime, is
`@cloudflare/vitest-plugin`, and that pool is built on Vitest. `bun test`
cannot run inside workerd. The Cloudflare-specific behaviour therefore stays on
Vitest: real D1 with the real migrations, Durable Object storage and alarms, R2,
and the Worker's bindings as `wrangler.jsonc` defines them.

The suite runs at production's compatibility date, the one in `wrangler.jsonc`.
`vitest.config.ts` refuses to start when the pool's runtime is older than that
date, rather than lowering it. Moving the date forward can therefore mean
updating `@cloudflare/vitest-plugin` in the same change.

Nothing else needs Vitest. The app, the Worker, the Node runtime and the
`bun test` half never import it. The Docker build stage installs it along with
the other devDependencies, but the runtime image carries only `dist/` and
`migrations/`, so a self-hosted server never runs or ships it. Everything that
does not need workerd is a `bun:test` spec.

## Where a test goes

**A spec lives in the same directory as the module it covers and is named after
it.** There is no mirror tree.

```
src/api/drives.ts          → src/api/drives.test.ts
src/core/derive/cost.ts    → src/core/derive/cost.test.ts
src/do/vehicle.ts          → src/do/vehicle.test.ts
```

- One module, several suites: if a spec outgrows one file, split it as
  `<module>.<aspect>.test.ts` (`drives.filters.test.ts` next to `drives.test.ts`).
  Everything before the first dot must name a real sibling module.
- `*.test.ts` and `*.workerd.test.ts` are unit and integration specs.
  `*.spec.ts` is reserved for the browser stories, so the suites can never
  collect each other's files.
- Cover a module where it lives, not where it is called from. Route handlers get
  HTTP specs beside the handler (`src/api/*.test.ts`); pure logic gets direct
  specs beside the function (`src/core/**`).

`test/` holds **shared support only — no specs**:

| File | What it is |
|---|---|
| `apply-migrations.ts` | Vitest `setupFiles`: applies the real D1 migrations |
| `workerd-env.ts` | `suiteEnv`: `cloudflare:test`'s `env` with the bindings only the suite has (`BLOBS`, `TEST_MIGRATIONS`) |
| `memory-storage.ts` | `memoryStorage()`: an in-memory `ActorStorage` for running an actor in a bun spec |
| `bun-test.d.ts` | the `bun:test` module types, for the projects that check bun specs |
| `fixtures.ts` | Tesla vehicle-data payloads (`parked`, `driving`, `charging`) |
| `http.ts` | `login`, `authed`, `getJson` against the real router |
| `db.ts` | `clearTables`, `clearVehicleDO`, `clearDurableObject` (retries the invalidation a shared singleton meets in a new file), `resetCar` |
| `seed.ts` | drive and charge row builders — what the logger would have written |
| `zipfile.ts` | builds a zip in memory, for the import's zip reader and bundle |
| `tessie-export.ts` | a small Tessie-shaped export, as CSV files or a zip |
| `fake-tesla.ts` | a fake Tesla behind one `fetch`: the Owner API's five requests and the token endpoint (rotation, spent tokens), with forced statuses, hangs and held requests |
| `local-db.ts` | `localDb()`: an in-memory SQLite with every migration and one car, for bun specs that run the real SQL |
| `machine-rig.ts` | `MachineRig`: the car state machine, its executor and the real `Repo` over `localDb()`, every write recorded and any one failable |
| `fake-volvo.ts` | a fake Volvo behind one `fetch`: the API (all three, quota per API, command paths refused), Volvo ID's token endpoint (Basic auth, PKCE, single-use codes, rotation with reuse detection) and the account-linking relay |

A helper moves into `test/` when a **second** spec needs it. Until then it stays
local to the file that uses it, where it is easier to read.

### Enforcement

`bun run test:layout` ([`scripts/check-test-layout.mjs`](../scripts/check-test-layout.mjs))
fails the build when

- a `*.test.ts` has no matching module beside it,
- a spec's imports disagree with its name — a `*.workerd.test.ts` importing
  `bun:test`, or a plain `*.test.ts` importing `vitest` or `cloudflare:test`,
- a spec appears under `test/`, or
- a `*.spec.ts` appears under `src/`, `app/` or `shared/`.

`bun run test` runs it before either runner, so the layout cannot drift. It also runs
`scripts/generate-migrations.mjs --check`, which fails when a file in
`migrations/` was added or changed without regenerating
`src/db/migrations.generated.ts` (the bundle the worker migrates itself from). Vitest itself only
collects `{src,shared,app}/**/*.workerd.test.ts` and excludes `e2e/` — a spec in the
wrong place fails the check rather than silently not running.

## Writing a bun spec

`describe`, `it`, `expect`, `beforeEach` and friends come from `bun:test`, as
does `vi` for the vitest-style helpers it implements (`vi.fn`, `vi.spyOn`, fake
timers). There is no `vi.stubGlobal`: stub a global with
`spyOn(globalThis, "fetch").mockImplementation(…)` and undo it with
`vi.restoreAllMocks()` in `afterEach`. Each spec file is typechecked by the
project of the code it covers (`test/bun-test.d.ts` brings in `bun:test` alone,
not Bun's globals).

Spec files run at the same time, several to a core, so a fixed sleep is a race:
wait for the thing itself, with `until()` from `test/until.ts`.

## Writing a worker spec

The pool runs everything inside workerd against one shared D1 database, which
sets a few rules:

- **Reset what you touch.** Isolated storage is off — it cannot stack
  SQLite-backed Durable Objects — so each suite clears its tables in
  `beforeEach` via `resetCar` / `resetLoggedCar` / `clearTables`.
- **Own your car id.** A Durable Object instance created by one spec file is
  invalidated for the next one, so two files must never share a car. Files are
  never run in parallel (`fileParallelism: false`), so distinct ids are enough.
- **The environment is pinned, not inherited.** `vitest.config.ts` sets
  `APP_PASSWORD`, `ENCRYPTION_KEY` and an empty `DEV_AUTOLOGIN`, so a developer's
  `.dev.vars` can never switch the suite to auto-login, and points
  `NOMINATIM_HOST` and `GITHUB_API_HOST` at non-URLs, so nothing can reach the
  network by accident.
- **Test at the lowest level that proves the behaviour.** Pure logic is
  tested with plain function calls. Derivations are known-answer tests. Anything with routing, validation or SQL in
  it goes through `SELF.fetch` on the real Hono app. The logging runtime is
  exercised through `runInDurableObject` with `fetch` stubbed to impersonate the
  Owner API.
- **Seed rows, don't mock queries.** `test/seed.ts` writes the rows the logger
  would have written, so read paths are tested against real SQL and real
  aggregation.

## End-to-end principles

The e2e suite documents the product as much as it verifies it. See
[`e2e/README.md`](../e2e/README.md) for the mechanics and
[`e2e/stories/README.md`](../e2e/stories/README.md) for the catalogue and how to add
a story. The principles behind them:

1. **Real stack, no network.** The real app on the Node runtime, the real
   migrations, local SQLite seeded from a generated world, one mock server for the Owner
   API, Nominatim and the elevation service, stubbed map tiles. A run works on a plane, needs no Tesla
   account, no Cloudflare account, and touches nothing deployed.
2. **A run means the same thing everywhere.** The suite passes its own
   `APP_PASSWORD` and `ENCRYPTION_KEY` in the servers' environment and never
   reads `.dev.vars` or `.env`; locale and time zone are pinned (`en-GB`,
   `Europe/Berlin`).
3. **Stories, not test cases.** One folder per thing a user is trying to do:
   `story.md` in prose, a spec that walks the same numbered steps, and the
   screenshots and screencast those steps produced. The spec's title is what the
   user achieves, not the code it happens to exercise.
4. **Drive it the way a user does.** `getByRole`, `getByLabel`, `getByText` —
   never CSS internals, and never the JSON API to set something up that the UI
   can do. If a step is awkward to express, that is a finding about the UI.
5. **Data belongs to the world, not the test.** New scenarios go into
   [`e2e/mocks/world.mjs`](../e2e/mocks/world.mjs), which the generator expands into
   coherent history — odometer, state of charge, degradation and costs all follow.
   All jitter comes from a seeded PRNG, and history is anchored to the seed
   moment so it always lands inside the app's date presets.
6. **Screenshots are documentation, not baselines.** Nothing is compared between
   runs; they exist so a story folder explains itself and a reviewer can see what
   changed. Dates in them move day to day, the layout does not.
7. **Every story runs at both sizes** — 1280×800 and 393×852 — because the mobile
   layout is a first-class surface, not a fallback.
8. **Writers clean up.** One Playwright worker, one seeded database, file order: a story that
   changes settings, prices a charge or creates a place puts things back, because
   both viewports walk it in turn.
9. **No retries.** `retries: 0`. A story that only passes sometimes is reporting a
   real defect — in the app, the seed data, or a missing wait — and gets fixed at
   the cause.
10. **Determinism has an edge, and it is documented.** Tiles are stubbed and the
    PRNG is seeded, but the browser clock is deliberately left alone: Leaflet
    fades tiles in by comparing `new Date()` against the fade's start, so pinning
    it leaves every map blank.
