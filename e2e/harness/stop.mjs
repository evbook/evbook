#!/usr/bin/env bun
/** Stops a stack left running by `E2E_KEEP_RUNNING=1` — one per viewport when `bun run e2e` started both. */

import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ARTIFACTS = resolve(dirname(fileURLToPath(import.meta.url)), "../.artifacts");
const files = [
  resolve(ARTIFACTS, "pids.json"),
  ...(existsSync(ARTIFACTS)
    ? readdirSync(ARTIFACTS, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => resolve(ARTIFACTS, entry.name, "pids.json"))
    : []),
].filter((file) => existsSync(file));

if (files.length === 0) {
  console.log("Nothing to stop.");
  process.exit(0);
}

for (const file of files) {
  for (const { name, pid } of JSON.parse(readFileSync(file, "utf8"))) {
    try {
      process.kill(-pid, "SIGTERM");
      console.log(`stopped ${name} (pid ${pid})`);
    } catch {
      console.log(`${name} (pid ${pid}) was already gone`);
    }
  }
  rmSync(file, { force: true });
}
