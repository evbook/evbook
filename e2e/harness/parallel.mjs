#!/usr/bin/env bun
/**
 * `bun run e2e`: both viewports at once, each in a Playwright run of its own.
 *
 * The stories write to their database (places, settings, an import), so one
 * run's stories go one at a time. Two runs, though, can go side by side when
 * each has its own stack: its own seeded databases, mock car and servers on
 * ports of its own, and its own artifacts folder. That halves a run, which
 * was mostly two viewports waiting on the same poll intervals in turn.
 *
 * The SPA and the server are built once, here, before either starts.
 * Arguments after `--` go to both runs (`bun run e2e -- --grep places`).
 */

import { execFileSync, spawn } from "node:child_process";
import { resolve } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const extra = process.argv.slice(2).filter((arg) => arg !== "--");

console.log("[e2e] building the SPA and the server…");
execFileSync("bun", ["run", "build:app"], { cwd: root, stdio: "pipe" });
execFileSync("bun", ["run", "build:server"], { cwd: root, stdio: "pipe" });

const RUNS = [
  { project: "desktop", offset: 0 },
  { project: "mobile", offset: 100 },
];

function run({ project, offset }) {
  const env = {
    ...process.env,
    E2E_SKIP_BUILD: "1",
    E2E_ARTIFACT_DIR: resolve(root, "e2e/.artifacts", project),
    E2E_STATE_DIR: resolve(root, "e2e/.state", project),
    E2E_MOCK_PORT: String(9199 + offset),
    E2E_APP_PORT: String(8788 + offset),
    E2E_AUTH_PORT: String(8789 + offset),
    E2E_LIVE_PORT: String(8790 + offset),
  };
  const child = spawn(
    "bunx",
    // The extra arguments first: `--project` takes several values, and would read
    // a story path that followed it as another project.
    ["playwright", "test", ...extra, "-c", "e2e/playwright.config.ts", "--project", project],
    { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] },
  );
  const prefix = (stream, out) => {
    let pending = "";
    stream.on("data", (chunk) => {
      pending += chunk.toString();
      const lines = pending.split("\n");
      pending = lines.pop();
      for (const line of lines) out.write(`[${project}] ${line}\n`);
    });
    stream.on("end", () => pending && out.write(`[${project}] ${pending}\n`));
  };
  prefix(child.stdout, process.stdout);
  prefix(child.stderr, process.stderr);
  return new Promise((done) => child.on("close", (code) => done(code ?? 1)));
}

const codes = await Promise.all(RUNS.map(run));
const failed = RUNS.filter((_, i) => codes[i] !== 0).map((r) => r.project);
if (failed.length > 0) {
  console.error(`[e2e] failed: ${failed.join(", ")} — reports under e2e/.artifacts/<viewport>/report`);
  process.exit(1);
}
console.log("[e2e] both viewports passed");
