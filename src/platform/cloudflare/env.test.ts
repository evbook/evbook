import { describe, expect, it } from "bun:test";
import { CLOUDFLARE_API_HOST } from "../../core/volvo/api";
import { toAppEnv } from "./env";

describe("toAppEnv", () => {
  it("gives every unset var and secret as an empty string, as AppConfig promises", () => {
    // A Worker whose secrets were never set and whose deploy declared no vars.
    const appEnv = toAppEnv({} as Env);
    const strings = Object.entries(appEnv).filter(([name]) => /^[A-Z_]+$/.test(name) && name !== "DB");
    expect(strings.length).toBeGreaterThan(15);
    for (const [name, value] of strings) {
      expect([name, value]).toEqual([name, name === "VOLVO_API_HOST" ? CLOUDFLARE_API_HOST : ""]);
    }
  });
});
