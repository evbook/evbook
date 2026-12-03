const enc = new TextEncoder();

export function toB64Url(buf: ArrayBuffer | Uint8Array): string {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function fromB64Url(s: string): Uint8Array {
  const b64 = s.replaceAll("-", "+").replaceAll("_", "/");
  const bin = atob(b64.padEnd(Math.ceil(b64.length / 4) * 4, "="));
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/**
 * The key sessions are signed with: HKDF of ENCRYPTION_KEY, salted with the
 * password and labelled for this one use. Its own key, not ENCRYPTION_KEY
 * itself, which also encrypts the stored credentials (`aesKey`, unchanged); and
 * salted with the password, so changing APP_PASSWORD signs every session out
 * without touching anything ENCRYPTION_KEY protects.
 */
async function sessionKey(secret: string, password: string): Promise<CryptoKey> {
  const material = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(password), info: enc.encode("evbook-session") },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign", "verify"],
  );
}

/** Session cookie value: `<expiryEpochMs>.<b64url(hmac(expiry))>`, keyed by `sessionKey`. */
export async function signSession(secret: string, password: string, expiresAtMs: number): Promise<string> {
  const key = await sessionKey(secret, password);
  const sig = await crypto.subtle.sign("HMAC", key, enc.encode(String(expiresAtMs)));
  return `${expiresAtMs}.${toB64Url(sig)}`;
}

export async function verifySession(secret: string, password: string, cookie: string | undefined): Promise<boolean> {
  if (!cookie) return false;
  const dot = cookie.indexOf(".");
  if (dot < 1) return false;
  const exp = cookie.slice(0, dot);
  const sig = cookie.slice(dot + 1);
  if (!/^\d+$/.test(exp) || Number(exp) < Date.now()) return false;
  try {
    const key = await sessionKey(secret, password);
    return await crypto.subtle.verify("HMAC", key, fromB64Url(sig).buffer as ArrayBuffer, enc.encode(exp));
  } catch {
    return false;
  }
}

/** Constant-time string comparison via HMAC of both operands. */
export async function safeEqual(a: string, b: string): Promise<boolean> {
  const key = (await crypto.subtle.generateKey({ name: "HMAC", hash: "SHA-256" }, false, ["sign"])) as CryptoKey;
  const [ha, hb] = await Promise.all([
    crypto.subtle.sign("HMAC", key, enc.encode(a)),
    crypto.subtle.sign("HMAC", key, enc.encode(b)),
  ]);
  const ua = new Uint8Array(ha);
  const ub = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < ua.length; i++) diff |= (ua[i] ?? 0) ^ (ub[i] ?? 0);
  return diff === 0;
}

async function aesKey(secret: string): Promise<CryptoKey> {
  const digest = await crypto.subtle.digest("SHA-256", enc.encode(secret));
  return crypto.subtle.importKey("raw", digest, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** AES-256-GCM. Output: b64url(iv || ciphertext). */
export async function encryptString(secret: string, plaintext: string): Promise<string> {
  const key = await aesKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, enc.encode(plaintext));
  const out = new Uint8Array(iv.length + ct.byteLength);
  out.set(iv);
  out.set(new Uint8Array(ct), iv.length);
  return toB64Url(out);
}

export async function decryptString(secret: string, payload: string): Promise<string> {
  const bytes = fromB64Url(payload);
  const key = await aesKey(secret);
  const pt = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: bytes.slice(0, 12) },
    key,
    bytes.slice(12).buffer as ArrayBuffer,
  );
  return new TextDecoder().decode(pt);
}

/** Random bytes as base64url: account names, OAuth state and PKCE verifiers. */
export function randomToken(bytes = 32): string {
  return toB64Url(crypto.getRandomValues(new Uint8Array(bytes)));
}

/** SHA-256 of a string, as lowercase hex: how OAuth codes and tokens are stored (src/db/oauth.ts). */
export async function sha256Hex(value: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(value)));
  let hex = "";
  for (const b of digest) hex += b.toString(16).padStart(2, "0");
  return hex;
}

/** SHA-256 of a string, as base64url: the PKCE S256 transform (RFC 7636 §4.2). */
export async function sha256B64Url(value: string): Promise<string> {
  return toB64Url(await crypto.subtle.digest("SHA-256", enc.encode(value)));
}

/**
 * What an OAuth grant remembers of the password it was approved under: an HMAC
 * of a fixed label, keyed like the session (HKDF of ENCRYPTION_KEY salted with
 * the password) but labelled for this use. Equal only while both secrets are
 * unchanged, so a new APP_PASSWORD disconnects every app, as it signs every
 * browser out; and it reveals nothing about the password.
 */
export async function passwordFingerprint(secret: string, password: string): Promise<string> {
  const material = await crypto.subtle.importKey("raw", enc.encode(secret), "HKDF", false, ["deriveKey"]);
  const key = await crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: enc.encode(password), info: enc.encode("evbook-oauth-grant") },
    material,
    { name: "HMAC", hash: "SHA-256", length: 256 },
    false,
    ["sign"],
  );
  return toB64Url(await crypto.subtle.sign("HMAC", key, enc.encode("grant")));
}
