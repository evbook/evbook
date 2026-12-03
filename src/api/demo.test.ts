import { describe, expect, it } from "bun:test";
import { app } from "../app";
import type { AppEnv } from "../platform/env";

/**
 * Demo mode lets anyone in without a password, so a write that reaches past
 * the fixture database — a logger against a maker's API, a broker connection
 * from the server, telemetry the owner never chose — must be refused before it
 * touches anything. The env below has nothing behind it: a refused request
 * never needs it, and one that got through would throw.
 */

const unreachable = new Proxy(
  {},
  {
    get() {
      throw new Error("a refused demo request reached the platform");
    },
  },
);

const demoEnv = {
  DEMO: "true",
  APP_PASSWORD: "",
  ENCRYPTION_KEY: "",
  DB: unreachable,
  actors: unreachable,
  mqtt: unreachable,
} as unknown as AppEnv;

function send(method: string, path: string, body: unknown) {
  return app.request(
    `https://demo.example${path}`,
    { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    demoEnv,
  );
}

describe("demo mode", () => {
  it.each([
    ["PUT", "/api/v1/cars/1/settings", { enabled: true }],
    ["PUT", "/api/v1/cars/1/settings", { enabled: false }],
    ["PUT", "/api/v1/mqtt", { enabled: true, url: "mqtt://internal:1883" }],
    ["PUT", "/api/v1/settings", { telemetryLevel: "extended" }],
    ["PUT", "/api/v1/settings", { mcp: true }],
    ["PUT", "/api/v1/settings", { mcp: false }],
    ["POST", "/api/v1/telemetry/error", { message: "boom" }],
    ["POST", "/api/v1/telemetry/feedback", { message: "hello" }],
    ["POST", "/api/v1/telemetry/survey", { surveyId: "x", status: "dismissed" }],
  ])("refuses %s %s %j", async (method, path, body) => {
    const res = await send(method, path, body);
    expect(res.status).toBe(403);
    expect(((await res.json()) as { error: string }).error).toBe("demo_mode");
  });
});
