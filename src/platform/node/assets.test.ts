import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { fileAssets } from "./assets";

/** The static file server alone; server.test.ts covers it behind the app. */

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "evbook-assets-"));
  const client = join(dir, "client");
  mkdirSync(join(client, "assets"), { recursive: true });
  writeFileSync(join(client, "index.html"), "shell");
  writeFileSync(join(client, "assets", "app-abc123.js"), "bundle");
  // A sibling whose name starts with the served directory's.
  mkdirSync(join(dir, "client-secret"));
  writeFileSync(join(dir, "client-secret", "key.txt"), "secret");
  return { dir, client };
}

const get = (assets: ReturnType<typeof fileAssets>, path: string) => assets.fetch(new Request(`http://evbook${path}`));

describe("fileAssets", () => {
  it("never serves a sibling directory that shares the name's prefix", async () => {
    const { client } = scratch();
    const assets = fileAssets(client);
    for (const path of ["/..%2Fclient-secret/key.txt", "/assets/..%2F..%2Fclient-secret/key.txt"]) {
      const response = await get(assets, path);
      expect(await response.text()).toBe("shell");
    }
  });

  it("caches only the files really under assets/ for a year", async () => {
    const { client } = scratch();
    const assets = fileAssets(client);
    const bundle = await get(assets, "/assets/app-abc123.js");
    expect(await bundle.text()).toBe("bundle");
    expect(bundle.headers.get("cache-control")).toBe("public, max-age=31536000, immutable");

    const escaped = await get(assets, "/assets/..%2Findex.html");
    expect(await escaped.text()).toBe("shell");
    expect(escaped.headers.get("cache-control")).not.toContain("immutable");
  });

  it("serves from a directory spelled with a trailing slash or as the working directory", async () => {
    const { client } = scratch();
    const bundle = await get(fileAssets(`${client}/`), "/assets/app-abc123.js");
    expect(await bundle.text()).toBe("bundle");

    const cwd = process.cwd();
    process.chdir(client);
    try {
      const assets = fileAssets(".");
      expect(await (await get(assets, "/assets/app-abc123.js")).text()).toBe("bundle");
      expect(await (await get(assets, "/some/route")).text()).toBe("shell");
    } finally {
      process.chdir(cwd);
    }
  });
});
