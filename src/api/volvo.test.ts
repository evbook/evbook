import { describe, expect, it } from "bun:test";
import { redirectUriOf } from "./volvo";

const CALLBACK = "/api/v1/auth/volvo/callback";

function request(headers: Record<string, string> = {}): Request {
  return new Request("http://127.0.0.1:8787/api/v1/volvo", { headers });
}

/** On Node, a connection from a proxy on the same machine. */
const local = () => "127.0.0.1";

describe("redirectUriOf", () => {
  it("is the request's own origin without a proxy", () => {
    expect(redirectUriOf(request(), local)).toBe(`http://127.0.0.1:8787${CALLBACK}`);
  });

  it("ignores forwarded headers on Workers, and from a caller that is not local", () => {
    const req = request({ "x-forwarded-host": "evil.example", "x-forwarded-proto": "https" });
    expect(redirectUriOf(req)).toBe(`http://127.0.0.1:8787${CALLBACK}`);
    expect(redirectUriOf(req, () => "203.0.113.7")).toBe(`http://127.0.0.1:8787${CALLBACK}`);
  });

  it("follows what the proxy says the browser used", () => {
    const req = request({ "x-forwarded-host": "evbook.example.com", "x-forwarded-proto": "https" });
    expect(redirectUriOf(req, local)).toBe(`https://evbook.example.com${CALLBACK}`);
  });

  it("takes the hop nearest the browser from a list", () => {
    const req = request({
      "x-forwarded-host": "evbook.example.com, internal:8080",
      "x-forwarded-proto": "https, http",
    });
    expect(redirectUriOf(req, local)).toBe(`https://evbook.example.com${CALLBACK}`);
  });

  it("ignores a forwarded value that is not a scheme or a host", () => {
    const req = request({ "x-forwarded-host": "evil.example/@x", "x-forwarded-proto": "javascript" });
    expect(redirectUriOf(req, local)).toBe(`http://127.0.0.1:8787${CALLBACK}`);
  });
});
