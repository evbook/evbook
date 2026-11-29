import { describe, expect, it } from "bun:test";
import { decryptString, encryptString, safeEqual, signSession, verifySession } from "./crypto";

describe("session cookies", () => {
  it("round-trips a valid session", async () => {
    const cookie = await signSession("secret", "password", Date.now() + 60_000);
    expect(await verifySession("secret", "password", cookie)).toBe(true);
  });

  it("rejects expired sessions", async () => {
    const cookie = await signSession("secret", "password", Date.now() - 1);
    expect(await verifySession("secret", "password", cookie)).toBe(false);
  });

  it("rejects tampered expiry", async () => {
    const cookie = await signSession("secret", "password", Date.now() + 60_000);
    const tampered = `${Date.now() + 999_999_999}.${cookie.split(".")[1]}`;
    expect(await verifySession("secret", "password", tampered)).toBe(false);
  });

  it("rejects a different key", async () => {
    const cookie = await signSession("secret", "password", Date.now() + 60_000);
    expect(await verifySession("other", "password", cookie)).toBe(false);
  });

  it("signs every session out when the password changes", async () => {
    const cookie = await signSession("secret", "password", Date.now() + 60_000);
    expect(await verifySession("secret", "new password", cookie)).toBe(false);
  });

  it("is not a bare HMAC under ENCRYPTION_KEY", async () => {
    // The key that encrypts the stored credentials signs nothing itself.
    const expiresAt = Date.now() + 60_000;
    const raw = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("secret"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", raw, new TextEncoder().encode(String(expiresAt))));
    const b64 = btoa(String.fromCharCode(...sig))
      .replaceAll("+", "-")
      .replaceAll("/", "_")
      .replaceAll("=", "");
    expect(await verifySession("secret", "password", `${expiresAt}.${b64}`)).toBe(false);
  });

  it("rejects garbage", async () => {
    expect(await verifySession("secret", "password", undefined)).toBe(false);
    expect(await verifySession("secret", "password", "")).toBe(false);
    expect(await verifySession("secret", "password", "abc.def")).toBe(false);
  });
});

describe("token encryption", () => {
  it("round-trips", async () => {
    const ct = await encryptString("key", "hello tokens");
    expect(ct).not.toContain("hello");
    expect(await decryptString("key", ct)).toBe("hello tokens");
  });

  it("fails with the wrong key", async () => {
    const ct = await encryptString("key", "hello");
    await expect(decryptString("wrong", ct)).rejects.toThrow();
  });

  it("uses a fresh IV per encryption", async () => {
    const a = await encryptString("key", "same");
    const b = await encryptString("key", "same");
    expect(a).not.toBe(b);
  });
});

describe("safeEqual", () => {
  it("compares correctly", async () => {
    expect(await safeEqual("a", "a")).toBe(true);
    expect(await safeEqual("a", "b")).toBe(false);
    expect(await safeEqual("a", "ab")).toBe(false);
  });
});
