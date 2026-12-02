import { describe, expect, it } from "bun:test";
import { teslaIssuer } from "./issuer";

describe("tesla issuer", () => {
  it("keeps Tesla's issuer", () => {
    expect(teslaIssuer("https://auth.tesla.com/oauth2/v3")).toBe("https://auth.tesla.com/oauth2/v3");
  });

  it("strips trailing slash", () => {
    expect(teslaIssuer("https://auth.tesla.cn/oauth2/v3/")).toBe("https://auth.tesla.cn/oauth2/v3");
  });

  it("falls back when the issuer names a host that is not Tesla's", () => {
    for (const iss of [
      "https://evil.example/oauth2/v3",
      "https://auth.tesla.com.evil.example/oauth2/v3",
      "https://evil.example.auth.tesla.com/oauth2/v3",
      "https://auth.tesla.com@evil.example/oauth2/v3",
      "https://auth.tesla.com:8443/oauth2/v3",
      "http://auth.tesla.com/oauth2/v3",
      "https://169.254.169.254/latest",
      "not a url",
    ]) {
      expect(teslaIssuer(iss), iss).toBe("https://auth.tesla.com/oauth2/v3");
    }
  });

  it("keeps Tesla's path but drops a query or fragment", () => {
    expect(teslaIssuer("https://auth.tesla.com/oauth2/v3?x=1#y")).toBe("https://auth.tesla.com/oauth2/v3");
    expect(teslaIssuer("https://AUTH.TESLA.CN/oauth2/v3")).toBe("https://auth.tesla.cn/oauth2/v3");
  });

  it("falls back when the claim is not a string", () => {
    expect(teslaIssuer(42)).toBe("https://auth.tesla.com/oauth2/v3");
    expect(teslaIssuer(undefined)).toBe("https://auth.tesla.com/oauth2/v3");
  });
});
