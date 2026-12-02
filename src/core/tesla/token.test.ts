import { describe, expect, it } from "bun:test";
import { CHINA_HOST, CHINA_ISSUER, FakeTesla, GLOBAL_HOST, GLOBAL_ISSUER, fakeJwt } from "../../../test/fake-tesla";
import { CHINA_API_HOST, GLOBAL_API_HOST, apiHostFor, refreshIssuer, requestTokens, signInIssuer } from "./token";

const NO_OVERRIDE = { TESLA_AUTH_ISSUER: "", TESLA_API_HOST: "" };

describe("issuer at sign-in (R12)", () => {
  it("E1: Tesla's global issuer is kept, with the global API host", () => {
    const issuer = signInIssuer(NO_OVERRIDE, fakeJwt({ iss: "https://auth.tesla.com/oauth2/v3" }));
    expect(issuer).toBe(GLOBAL_ISSUER);
    expect(apiHostFor(NO_OVERRIDE, issuer)).toBe(GLOBAL_HOST);
  });

  it("E2: China's issuer loses its trailing slash and picks China's API host", () => {
    const issuer = signInIssuer(NO_OVERRIDE, fakeJwt({ iss: "https://auth.tesla.cn/oauth2/v3/" }));
    expect(issuer).toBe(CHINA_ISSUER);
    expect(apiHostFor(NO_OVERRIDE, issuer)).toBe(CHINA_HOST);
  });

  it("E3: a token that is not a JWT gives the global issuer", () => {
    expect(signInIssuer(NO_OVERRIDE, "not-a-jwt")).toBe(GLOBAL_ISSUER);
    expect(signInIssuer(NO_OVERRIDE, "a")).toBe(GLOBAL_ISSUER);
    expect(signInIssuer(NO_OVERRIDE, "")).toBe(GLOBAL_ISSUER);
  });

  const foreign: unknown[] = [
    "https://evil.example/oauth2/v3",
    "https://auth.tesla.com.evil.example/oauth2/v3",
    "https://evil.example.auth.tesla.com/oauth2/v3",
    "https://auth.tesla.com@evil.example/oauth2/v3",
    "https://auth.tesla.com:8443/oauth2/v3",
    "http://auth.tesla.com/oauth2/v3",
    "https://169.254.169.254/latest",
    42,
    undefined,
  ];
  for (const iss of foreign) {
    it(`E4: iss ${JSON.stringify(iss) ?? "absent"} gives the global issuer`, () => {
      const claims = iss === undefined ? { sub: "x" } : { iss };
      expect(signInIssuer(NO_OVERRIDE, fakeJwt(claims))).toBe(GLOBAL_ISSUER);
    });
  }

  it("E5: TESLA_AUTH_ISSUER is used as given, and the API host stays global", () => {
    const env = { TESLA_AUTH_ISSUER: "http://localhost:9099/oauth2/v3", TESLA_API_HOST: "" };
    const issuer = signInIssuer(env, fakeJwt({ iss: "https://auth.tesla.com/oauth2/v3" }));
    expect(issuer).toBe("http://localhost:9099/oauth2/v3");
    expect(apiHostFor(env, issuer)).toBe(GLOBAL_API_HOST);
  });

  it("E5: TESLA_API_HOST, when set, is the API host", () => {
    const env = { TESLA_AUTH_ISSUER: "http://localhost:9099/oauth2/v3", TESLA_API_HOST: "http://localhost:9098" };
    expect(apiHostFor(env, CHINA_ISSUER)).toBe("http://localhost:9098");
  });
});

describe("issuer at refresh (R13) and API host (R14)", () => {
  it("E6: a stored foreign issuer is checked again: the global one", () => {
    expect(refreshIssuer(NO_OVERRIDE, "https://evil.example/oauth2/v3")).toBe(GLOBAL_ISSUER);
    expect(refreshIssuer(NO_OVERRIDE, CHINA_ISSUER)).toBe(CHINA_ISSUER);
    expect(refreshIssuer(NO_OVERRIDE, undefined)).toBe(GLOBAL_ISSUER);
  });

  it("follows TESLA_AUTH_ISSUER at refresh too", () => {
    expect(refreshIssuer({ TESLA_AUTH_ISSUER: "http://localhost:9099/x" }, CHINA_ISSUER)).toBe(
      "http://localhost:9099/x",
    );
  });

  it("picks China's API host for any issuer host ending in .cn, the global one otherwise", () => {
    expect(apiHostFor(NO_OVERRIDE, "https://auth.tesla.cn/oauth2/v3")).toBe(CHINA_API_HOST);
    expect(apiHostFor(NO_OVERRIDE, "http://localhost:9099/oauth2/v3")).toBe(GLOBAL_API_HOST);
    expect(apiHostFor(NO_OVERRIDE, "not a url")).toBe(GLOBAL_API_HOST);
    expect(apiHostFor(NO_OVERRIDE, "")).toBe(GLOBAL_API_HOST);
    expect(apiHostFor(NO_OVERRIDE, 42)).toBe(GLOBAL_API_HOST);
  });
});

describe("token request", () => {
  it("posts the refresh grant as JSON to {issuer}/token and answers the rotated pair", async () => {
    const fake = new FakeTesla().addAccount("a", "refresh-0");
    const result = await requestTokens(fake.fetch, GLOBAL_ISSUER, "refresh-0");
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.expiresIn).toBe(28_800);
    expect(result.value.refreshToken).not.toBe("refresh-0");
    const [call] = fake.calls;
    expect(call!.url).toBe(`${GLOBAL_ISSUER}/token`);
    expect(call!.headers.get("content-type")).toBe("application/json");
    expect(call!.headers.get("user-agent")).toBe("EVBook");
    expect(call!.headers.get("authorization")).toBeNull();
    expect(JSON.parse(call!.body)).toEqual({
      grant_type: "refresh_token",
      scope: "openid email offline_access",
      client_id: "ownerapi",
      refresh_token: "refresh-0",
    });
  });

  it("is refused at 400 and 401 (a spent refresh token included)", async () => {
    const fake = new FakeTesla().addAccount("a", "refresh-0");
    expect((await requestTokens(fake.fetch, GLOBAL_ISSUER, "refresh-0")).ok).toBe(true);
    expect(await requestTokens(fake.fetch, GLOBAL_ISSUER, "refresh-0")).toEqual({
      ok: false,
      error: { kind: "token_refused" },
    });
    fake.failNext("/token", 400, '{"error":"invalid_request"}');
    expect(await requestTokens(fake.fetch, GLOBAL_ISSUER, "x")).toEqual({
      ok: false,
      error: { kind: "token_refused" },
    });
  });

  it("times out at its deadline, and at 504", async () => {
    const fake = new FakeTesla();
    fake.hangNext("/token");
    expect(await requestTokens(fake.fetch, GLOBAL_ISSUER, "r", 20)).toEqual({ ok: false, error: { kind: "timeout" } });
    fake.failNext("/token", 504);
    expect(await requestTokens(fake.fetch, GLOBAL_ISSUER, "r")).toEqual({ ok: false, error: { kind: "timeout" } });
  });

  it("is a generic error on any other status, without quoting Tesla's body", async () => {
    const fake = new FakeTesla();
    fake.failNext("/token", 503, "echo: refresh-secret");
    const result = await requestTokens(fake.fetch, GLOBAL_ISSUER, "refresh-secret");
    expect(result).toEqual({
      ok: false,
      error: { kind: "api_error", status: 503, message: "token endpoint answered HTTP 503" },
    });
  });

  it("is a generic error on a 2xx without a usable pair", async () => {
    const fake = new FakeTesla();
    for (const body of [
      "{}",
      '{"access_token":"a","refresh_token":"b","expires_in":0}',
      "not json",
      '{"response":{}}',
    ]) {
      fake.failNext("/token", 200, body);
      const result = await requestTokens(fake.fetch, GLOBAL_ISSUER, "r");
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error.kind).toBe("api_error");
    }
  });

  it("is a generic error without a status when the network fails", async () => {
    const failing = (async () => {
      throw new TypeError("fetch failed");
    }) as unknown as typeof fetch;
    expect(await requestTokens(failing, GLOBAL_ISSUER, "r")).toEqual({
      ok: false,
      error: { kind: "api_error", status: null, message: "fetch failed" },
    });
  });
});
