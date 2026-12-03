import { env } from "cloudflare:test";
import { afterEach, describe, expect, it } from "vitest";
import { isMcpEnabled, isOAuthEnabled } from "./mcpGate";
import { toAppEnv } from "../platform/cloudflare/env";
import { setMcp } from "../../test/db";

describe("the MCP switch", () => {
  afterEach(() => setMcp(false));

  it("is off until the owner turns it on", async () => {
    await setMcp(false);
    expect(await isMcpEnabled(toAppEnv(env))).toBe(false);
    expect(await isOAuthEnabled(toAppEnv(env))).toBe(false);
    await setMcp(true);
    expect(await isMcpEnabled(toAppEnv(env))).toBe(true);
    expect(await isOAuthEnabled(toAppEnv(env))).toBe(true);
  });

  it("never turns OAuth on in the demo, where everyone is let in", async () => {
    await setMcp(true);
    expect(await isOAuthEnabled({ ...toAppEnv(env), DEMO: "true" })).toBe(false);
  });
});
