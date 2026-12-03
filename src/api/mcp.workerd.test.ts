import { SELF, env } from "cloudflare:test";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { app } from "../app";
import { toAppEnv } from "../platform/cloudflare/env";
import { clearTables, setMcp } from "../../test/db";
import { authed, login } from "../../test/http";
import { connectedClient } from "../../test/oauth";
import { resetLoggedCar, seedDrive } from "../../test/seed";

/** The MCP server through the real app (src/api/mcp.ts), as an MCP client speaking 2025-era JSON-RPC sees it. */

const CAR_ID = 61;
const DRIVE_AT = Date.UTC(2026, 10, 3, 8, 0, 0);

interface RpcResult {
  result?: {
    tools?: { name: string; annotations?: { readOnlyHint?: boolean } }[];
    content?: { type: string; text: string }[];
    isError?: boolean;
    serverInfo?: { name: string };
    instructions?: string;
  };
  error?: { message: string };
}

function rpc(method: string, params: object, accessToken?: string, id = 1) {
  return new Request("https://x/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": "2025-06-18",
      ...(accessToken && { authorization: `Bearer ${accessToken}` }),
    },
    body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
  });
}

const INITIALIZE = { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "spec", version: "1" } };

async function call(accessToken: string, name: string, args: object = {}): Promise<RpcResult> {
  const res = await SELF.fetch(rpc("tools/call", { name, arguments: args }, accessToken));
  expect(res.status).toBe(200);
  return (await res.json()) as RpcResult;
}

beforeEach(async () => {
  await clearTables("oauth_tokens", "oauth_grants", "oauth_clients");
  await setMcp(true);
  await resetLoggedCar(CAR_ID, { vin: "5YJ3E1EA0KF000061" });
});

// The settings row is shared with every other spec file.
afterAll(() => setMcp(false));

describe("signing in", () => {
  it("sends an app with no token to discovery", async () => {
    const res = await SELF.fetch(rpc("initialize", INITIALIZE));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toBe(
      'Bearer resource_metadata="https://x/.well-known/oauth-protected-resource/mcp", scope="read"',
    );
    expect(res.headers.get("access-control-expose-headers")).toContain("WWW-Authenticate");
  });

  it("refuses an unknown token", async () => {
    const res = await SELF.fetch(rpc("initialize", INITIALIZE, "evb_at_made_up"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain('error="invalid_token"');
  });

  it("never takes the browser session", async () => {
    const cookie = await login();
    const res = await SELF.fetch(rpc("initialize", INITIALIZE), { headers: { cookie } });
    expect(res.status).toBe(401);
  });

  it("never lets an access token into the app's own API", async () => {
    const { tokens } = await connectedClient();
    const res = await SELF.fetch("https://x/api/v1/drives", {
      headers: { authorization: `Bearer ${tokens.access_token}` },
    });
    expect(res.status).toBe(401);
  });

  it("answers a preflight from a browser-based client", async () => {
    const res = await SELF.fetch("https://x/mcp", {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:6274",
        "access-control-request-method": "POST",
        "access-control-request-headers": "authorization",
      },
    });
    expect(res.status).toBe(204);
    expect(res.headers.get("access-control-allow-origin")).toBe("*");
  });
});

describe("tools", () => {
  it("initializes and lists only read-only tools", async () => {
    const { tokens } = await connectedClient();
    const init = (await (await SELF.fetch(rpc("initialize", INITIALIZE, tokens.access_token))).json()) as RpcResult;
    expect(init.result?.serverInfo?.name).toBe("evbook");
    expect(init.result?.instructions).toContain("get_preferences");

    const listed = (await (await SELF.fetch(rpc("tools/list", {}, tokens.access_token, 2))).json()) as RpcResult;
    const tools = listed.result?.tools ?? [];
    expect(tools.map((t) => t.name)).toContain("list_drives");
    for (const tool of tools) expect(tool.annotations?.readOnlyHint, tool.name).toBe(true);
  });

  it("reads drives through the API, without coordinates and with ISO times", async () => {
    await seedDrive(CAR_ID, { startAt: DRIVE_AT, distance: 12.5 });
    const { tokens } = await connectedClient();
    const result = await call(tokens.access_token, "list_drives", {
      carId: CAR_ID,
      from: "2026-11-01",
      to: "2026-12-01",
    });
    expect(result.result?.isError).toBeFalsy();
    const text = result.result!.content![0]!.text;
    const body = JSON.parse(text) as { drives: { id: number; startAt: string; distanceKm: number }[] };
    expect(body.drives).toHaveLength(1);
    expect(body.drives[0]).toMatchObject({ startAt: "2026-11-03T08:00:00.000Z", distanceKm: 12.5 });
    expect(text).not.toMatch(/latitude|longitude/i);

    const drive = await call(tokens.access_token, "get_drive", { driveId: body.drives[0]!.id });
    expect(drive.result!.content![0]!.text).not.toMatch(/latitude|longitude|"positions"/i);
  });

  it("leaves the VIN out of the car list", async () => {
    const { tokens } = await connectedClient();
    const text = (await call(tokens.access_token, "list_cars")).result!.content![0]!.text;
    expect(JSON.parse(text)).toEqual([expect.objectContaining({ id: CAR_ID, name: `Car ${CAR_ID}` })]);
    expect(text).not.toContain("5YJ3E1EA0KF000061");
  });

  it("answers a missing row as a tool error, not a protocol error", async () => {
    const { tokens } = await connectedClient();
    const result = await call(tokens.access_token, "get_drive", { driveId: 999_999 });
    expect(result.result?.isError).toBe(true);
  });

  it("refuses arguments the tool does not take", async () => {
    const { tokens } = await connectedClient();
    const result = await call(tokens.access_token, "list_drives", { from: "last tuesday" });
    expect(result.error ?? result.result?.isError).toBeTruthy();
  });

  it("notes when the app was last used, at most hourly", async () => {
    const { tokens } = await connectedClient();
    await call(tokens.access_token, "list_cars");
    const first = await env.DB.prepare("SELECT last_used_at FROM oauth_grants").first<{ last_used_at: number }>();
    expect(first?.last_used_at).toBeGreaterThan(0);
    await env.DB.prepare("UPDATE oauth_grants SET last_used_at = ?")
      .bind(first!.last_used_at - 1)
      .run();
    await call(tokens.access_token, "list_cars");
    const second = await env.DB.prepare("SELECT last_used_at FROM oauth_grants").first<{ last_used_at: number }>();
    expect(second?.last_used_at).toBe(first!.last_used_at - 1);
  });
});

describe("the switch", () => {
  it("is 404 with MCP off, token or not", async () => {
    const { tokens } = await connectedClient();
    await setMcp(false);
    const off = toAppEnv(env);
    expect((await app.fetch(rpc("initialize", INITIALIZE), off)).status).toBe(404);
    expect((await app.fetch(rpc("initialize", INITIALIZE, tokens.access_token), off)).status).toBe(404);
    expect((await app.fetch(new Request("https://x/mcp/", { method: "POST" }), off)).status).toBe(404);
  });

  it("answers on /mcp/ with a trailing slash as well", async () => {
    const { tokens } = await connectedClient();
    const res = await SELF.fetch(
      new Request("https://x/mcp/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2025-06-18",
          authorization: `Bearer ${tokens.access_token}`,
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: INITIALIZE }),
      }),
    );
    expect(res.status).toBe(200);
    expect(((await res.json()) as RpcResult).result?.serverInfo?.name).toBe("evbook");
  });

  it("opens /mcp without sign-in on the demo", async () => {
    const demo = { ...toAppEnv(env), DEMO: "true" };
    const res = await app.fetch(rpc("tools/call", { name: "list_cars", arguments: {} }), demo);
    expect(res.status).toBe(200);
    const body = (await res.json()) as RpcResult;
    expect(body.result?.isError).toBeFalsy();
  });

  it("is off in the demo when the switch is", async () => {
    await setMcp(false);
    const res = await app.fetch(rpc("initialize", INITIALIZE), { ...toAppEnv(env), DEMO: "true" });
    expect(res.status).toBe(404);
  });

  it("leaves the session-guarded API to the session", async () => {
    const cookie = await login();
    expect((await authed(cookie, "/api/v1/cars")).status).toBe(200);
  });
});
