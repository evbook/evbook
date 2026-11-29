import { describe, expect, it } from "bun:test";
import { jwtClaims } from "./jwt";

const part = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_");

describe("jwtClaims", () => {
  it("reads a base64url payload, padding or not", () => {
    expect(jwtClaims(`h.${part({ exp: 1_700_000_000, iss: "https://auth.tesla.com/oauth2/v3" })}.s`)).toEqual({
      exp: 1_700_000_000,
      iss: "https://auth.tesla.com/oauth2/v3",
    });
    // "?>?" is "Pz4/" in base64 and "Pz4_" in base64url.
    expect(jwtClaims(`h.${part({ a: "?>?" })}.s`)).toEqual({ a: "?>?" });
  });

  it("is null for anything that is not a JWT with an object payload", () => {
    expect(jwtClaims("opaque-token")).toBeNull();
    expect(jwtClaims("h..s")).toBeNull();
    expect(jwtClaims("h.!!!.s")).toBeNull();
    expect(jwtClaims(`h.${part([1, 2])}.s`)).toBeNull();
    expect(jwtClaims(`h.${part(42)}.s`)).toBeNull();
  });
});
