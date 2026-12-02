#!/usr/bin/env bun
// Fails when a file in the repository names a project EVBook must not name, in
// its path or its contents. Run by `bun run test`.
//
// It reads what git tracks plus untracked files that are not ignored, so a new
// file is caught before it is committed; ignored folders such as `tmp/` are
// left alone. The patterns tolerate a space, `_` or `-` between the parts, and
// are written so that this file does not match them itself.

import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const FORBIDDEN = [/tesla[\s_-]*mate/i];
const IGNORED_DIRS = new Set([".git", "node_modules", "dist", ".wrangler", ".cloudflare", "tmp", "data"]);

function walkFiles(dir = root, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      walkFiles(join(dir, entry.name), out);
    } else if (entry.isFile()) {
      out.push(relative(root, join(dir, entry.name)));
    }
  }
  return out;
}

function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return [...new Set(out.split("\0").filter(Boolean))];
  } catch {
    return walkFiles();
  }
}

const problems = [];
const files = listFiles();

for (const file of files) {
  if (FORBIDDEN.some((pattern) => pattern.test(file))) problems.push(`${file}: the path`);
  const path = join(root, file);
  // A tracked file deleted in the working tree is not there to read.
  if (!existsSync(path) || !statSync(path).isFile()) continue;
  const lines = readFileSync(path, "utf8").split("\n");
  lines.forEach((line, i) => {
    if (FORBIDDEN.some((pattern) => pattern.test(line))) problems.push(`${file}:${i + 1}`);
  });
}

if (problems.length > 0) {
  console.error("check-names: a forbidden name appears in:");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
console.log(`check-names: OK (${files.length} files)`);
