import { describe, expect, it } from "bun:test";
import { isMcpEnabled, isOAuthEnabled } from "./mcpGate";

describe("the MCP flag", () => {
  it('is on only for exactly "true"', () => {
    expect(isMcpEnabled({ MCP: "true" })).toBe(true);
    for (const value of ["", "1", "yes", "TRUE", "false"]) expect(isMcpEnabled({ MCP: value }), value).toBe(false);
  });

  it("never turns OAuth on in the demo, where everyone is let in", () => {
    expect(isOAuthEnabled({ MCP: "true", DEMO: "" })).toBe(true);
    expect(isOAuthEnabled({ MCP: "true", DEMO: "true" })).toBe(false);
    expect(isOAuthEnabled({ MCP: "", DEMO: "" })).toBe(false);
  });
});
