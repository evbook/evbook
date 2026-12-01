#!/usr/bin/env bun
// Fails when a file in the repository names a project EVBook must not name, in
// its path or its contents. Run by `bun run test`.
//
// It reads what git tracks plus untracked files that are not ignored, so a new
// file is caught before it is committed; ignored folders such as `tmp/` are
// left alone. The patterns tolerate a space, `_` or `-` between the parts, and
// are written so that this file does not match them itself.

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const FORBIDDEN = [/tesla[\s_-]*mate/i];

function listFiles() {
  try {
    const out = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
      cwd: root,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    return [...new Set(out.split("\0").filter(Boolean))];
  } catch (error) {
    console.error(`check-names: could not list the repository's files with git (${error.message})`);
    process.exit(1);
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
