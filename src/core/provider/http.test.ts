import { describe, expect, it } from "bun:test";
import { MAX_BODY, fetchJson, retryAfterMs } from "./http";

describe("retryAfterMs", () => {
  it("reads seconds and HTTP dates, and nothing else", () => {
    expect(retryAfterMs("30")).toBe(30_000);
    expect(retryAfterMs(new Date(1_000_000 + 5_000).toUTCString(), 1_000_000)).toBe(5_000);
    expect(retryAfterMs(new Date(1_000_000 - 5_000).toUTCString(), 1_000_000)).toBe(0);
    expect(retryAfterMs(null)).toBeNull();
    expect(retryAfterMs("soon")).toBeNull();
  });
});

describe("fetchJson", () => {
  const answer = (body: string, init?: ResponseInit) => (async () => new Response(body, init)) as typeof fetch;

  it("hands back a 2xx JSON answer with its text", async () => {
    const got = await fetchJson(answer('{"a":1}', { headers: { "x-n": "2" } }), "https://x/", {}, 1_000);
    expect(got).toMatchObject({ kind: "json", status: 200, text: '{"a":1}', value: { a: 1 } });
    expect(got.headers?.get("x-n")).toBe("2");
  });

  it("leaves any other status to the caller, body and headers included", async () => {
    const got = await fetchJson(
      answer("nope", { status: 429, headers: { "retry-after": "5" } }),
      "https://x/",
      {},
      1_000,
    );
    expect(got).toMatchObject({ kind: "status", status: 429, text: "nope" });
    expect(got.headers?.get("retry-after")).toBe("5");
  });

  it("fails an answer that is too large or not JSON, while still classifying oversized error statuses", async () => {
    const big = await fetchJson(answer("x".repeat(MAX_BODY + 1), { status: 200 }), "https://x/", {}, 1_000);
    expect(big).toMatchObject({ kind: "failed", status: 200, message: "response too large" });
    const bigErr = await fetchJson(
      answer("x".repeat(MAX_BODY + 100), { status: 429, headers: { "retry-after": "12" } }),
      "https://x/",
      {},
      1_000,
    );
    expect(bigErr).toMatchObject({ kind: "status", status: 429 });
    expect(bigErr.kind === "status" && bigErr.text.length).toBe(MAX_BODY);
    expect(bigErr.headers?.get("retry-after")).toBe("12");
    const html = await fetchJson(answer("<html>"), "https://x/", {}, 1_000);
    expect(html).toMatchObject({ kind: "failed", status: 200, message: "response is not JSON" });
  });

  it("fails a request that throws or outlives its deadline, and never throws itself", async () => {
    const down = (async () => {
      throw new Error("connection refused");
    }) as unknown as typeof fetch;
    expect(await fetchJson(down, "https://x/", {}, 1_000)).toEqual({
      kind: "failed",
      status: 0,
      headers: null,
      message: "connection refused",
    });
    const slow = ((_url: string, init: RequestInit) =>
      new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(init.signal?.reason));
      })) as unknown as typeof fetch;
    expect(await fetchJson(slow, "https://x/", {}, 5)).toMatchObject({ kind: "failed", message: "timed out" });
  });

  it("passes the method, headers and body through", async () => {
    let seen: RequestInit | undefined;
    const spy = (async (_url: string, init: RequestInit) => {
      seen = init;
      return new Response("{}");
    }) as unknown as typeof fetch;
    await fetchJson(spy, "https://x/", { method: "POST", headers: { a: "b" }, body: "{}" }, 1_000);
    expect(seen).toMatchObject({ method: "POST", headers: { a: "b" }, body: "{}" });
    expect(seen?.signal).toBeInstanceOf(AbortSignal);
  });
});
