import type { OAuthGrantDto } from "@shared/api-types";
import { CODE_TTL_MS, redirectHost, type ClientDescription } from "../core/oauth";
import { randomToken } from "../core/crypto";
import type { SqlDatabase } from "../platform/ports";

/**
 * The OAuth tables (migrations/0021_oauth.sql): clients, the grants the owner
 * approved, and the codes and tokens issued under them, stored by hash.
 */

export interface StoredClient extends ClientDescription {
  clientId: string;
  kind: "registered" | "metadata";
  fetchedAt: number | null;
}

interface ClientRow {
  client_id: string;
  name: string;
  redirect_uris: string;
  kind: "registered" | "metadata";
  fetched_at: number | null;
}

function toClient(row: ClientRow): StoredClient {
  return {
    clientId: row.client_id,
    name: row.name,
    redirectUris: JSON.parse(row.redirect_uris) as string[],
    kind: row.kind,
    fetchedAt: row.fetched_at,
  };
}

export async function getClient(db: SqlDatabase, clientId: string): Promise<StoredClient | null> {
  const row = await db
    .prepare("SELECT client_id, name, redirect_uris, kind, fetched_at FROM oauth_clients WHERE client_id = ?")
    .bind(clientId)
    .first<ClientRow>();
  return row ? toClient(row) : null;
}

/** How many clients registered in the last hour and never approved: the cap on open registration. */
export async function recentUnapprovedClients(db: SqlDatabase, now: number): Promise<number> {
  const row = await db
    .prepare(
      "SELECT COUNT(*) AS n FROM oauth_clients c WHERE c.created_at > ? " +
        "AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = c.client_id)",
    )
    .bind(now - 60 * 60_000)
    .first<{ n: number }>();
  return row?.n ?? 0;
}

export async function registerClient(db: SqlDatabase, client: ClientDescription, now: number): Promise<string> {
  const clientId = `evb_client_${randomToken(16)}`;
  await db
    .prepare(
      "INSERT INTO oauth_clients (client_id, name, redirect_uris, kind, created_at) VALUES (?, ?, ?, 'registered', ?)",
    )
    .bind(clientId, client.name, JSON.stringify(client.redirectUris), now)
    .run();
  return clientId;
}

/** A metadata document, as last read from its URL. */
export async function saveMetadataClient(
  db: SqlDatabase,
  clientId: string,
  client: ClientDescription,
  now: number,
): Promise<void> {
  await db
    .prepare(
      "INSERT INTO oauth_clients (client_id, name, redirect_uris, kind, fetched_at, created_at) " +
        "VALUES (?1, ?2, ?3, 'metadata', ?4, ?4) " +
        "ON CONFLICT(client_id) DO UPDATE SET name = excluded.name, redirect_uris = excluded.redirect_uris, fetched_at = excluded.fetched_at",
    )
    .bind(clientId, client.name, JSON.stringify(client.redirectUris), now)
    .run();
}

/** Whether the owner already approved this client under the current password and it is still connected. */
export async function hasActiveGrant(
  db: SqlDatabase,
  clientId: string,
  passwordFp: string,
  now: number,
): Promise<boolean> {
  const row = await db
    .prepare(
      "SELECT 1 FROM oauth_grants g WHERE g.client_id = ? AND g.password_fp = ? AND EXISTS " +
        "(SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > ?)",
    )
    .bind(clientId, passwordFp, now)
    .first();
  return row !== null;
}

/** An approval: a new grant, and the one-time code that starts it. */
export async function createGrant(
  db: SqlDatabase,
  input: {
    clientId: string;
    passwordFp: string;
    codeHash: string;
    codeChallenge: string;
    redirectUri: string;
    now: number;
  },
): Promise<number> {
  const grant = await db
    .prepare("INSERT INTO oauth_grants (client_id, password_fp, redirect_uri, created_at) VALUES (?, ?, ?, ?)")
    .bind(input.clientId, input.passwordFp, input.redirectUri, input.now)
    .run();
  const grantId = grant.meta.last_row_id;
  await db
    .prepare(
      "INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at, code_challenge, redirect_uri) VALUES (?, ?, 'code', ?, ?, ?)",
    )
    .bind(input.codeHash, grantId, input.now + CODE_TTL_MS, input.codeChallenge, input.redirectUri)
    .run();
  return grantId;
}

export interface UsedToken {
  grantId: number;
  clientId: string;
  passwordFp: string;
  codeChallenge: string | null;
  redirectUri: string | null;
}

/**
 * Spends a code or refresh token: marks it used if it is live and unused, in
 * one statement, so two requests racing with the same value cannot both win.
 *
 * `replayed` means the value was real but already spent. Per OAuth 2.1 that is
 * treated as theft: the caller revokes the whole grant.
 */
export async function spendToken(
  db: SqlDatabase,
  hash: string,
  kind: "code" | "refresh",
  now: number,
): Promise<{ status: "ok"; token: UsedToken } | { status: "replayed"; grantId: number } | { status: "invalid" }> {
  const spent = await db
    .prepare("UPDATE oauth_tokens SET used_at = ? WHERE hash = ? AND kind = ? AND used_at IS NULL AND expires_at > ?")
    .bind(now, hash, kind, now)
    .run();
  const row = await db
    .prepare(
      "SELECT t.grant_id, t.used_at, t.code_challenge, t.redirect_uri, g.client_id, g.password_fp " +
        "FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ? AND t.kind = ?",
    )
    .bind(hash, kind)
    .first<{
      grant_id: number;
      used_at: number | null;
      code_challenge: string | null;
      redirect_uri: string | null;
      client_id: string;
      password_fp: string;
    }>();
  if (!row) return { status: "invalid" };
  if (spent.meta.changes !== 1) {
    return row.used_at !== null ? { status: "replayed", grantId: row.grant_id } : { status: "invalid" };
  }
  return {
    status: "ok",
    token: {
      grantId: row.grant_id,
      clientId: row.client_id,
      passwordFp: row.password_fp,
      codeChallenge: row.code_challenge,
      redirectUri: row.redirect_uri,
    },
  };
}

export async function issueTokens(
  db: SqlDatabase,
  grantId: number,
  tokens: { accessHash: string; accessExpiresAt: number; refreshHash: string; refreshExpiresAt: number },
): Promise<void> {
  const insert = "INSERT INTO oauth_tokens (hash, grant_id, kind, expires_at) VALUES (?, ?, ?, ?)";
  await db.batch([
    db.prepare(insert).bind(tokens.accessHash, grantId, "access", tokens.accessExpiresAt),
    db.prepare(insert).bind(tokens.refreshHash, grantId, "refresh", tokens.refreshExpiresAt),
  ]);
}

export interface AccessGrant {
  grantId: number;
  clientId: string;
  passwordFp: string;
  lastUsedAt: number | null;
}

/** The grant behind a live access token, or null. */
export async function findAccessToken(db: SqlDatabase, hash: string, now: number): Promise<AccessGrant | null> {
  const row = await db
    .prepare(
      "SELECT g.id, g.client_id, g.password_fp, g.last_used_at FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id " +
        "WHERE t.hash = ? AND t.kind = 'access' AND t.expires_at > ?",
    )
    .bind(hash, now)
    .first<{ id: number; client_id: string; password_fp: string; last_used_at: number | null }>();
  return row
    ? { grantId: row.id, clientId: row.client_id, passwordFp: row.password_fp, lastUsedAt: row.last_used_at }
    : null;
}

const TOUCH_EVERY_MS = 60 * 60_000;

/** "Last used" for Settings, written at most once an hour: every tool call writing it would cost a D1 write each. */
export async function touchGrant(db: SqlDatabase, grant: AccessGrant, now: number): Promise<void> {
  if (grant.lastUsedAt !== null && now - grant.lastUsedAt < TOUCH_EVERY_MS) return;
  await db.prepare("UPDATE oauth_grants SET last_used_at = ? WHERE id = ?").bind(now, grant.grantId).run();
}

/** Removes a grant and every code and token issued under it. */
export async function revokeGrant(db: SqlDatabase, grantId: number): Promise<boolean> {
  const [, removed] = await db.batch([
    db.prepare("DELETE FROM oauth_tokens WHERE grant_id = ?").bind(grantId),
    db.prepare("DELETE FROM oauth_grants WHERE id = ?").bind(grantId),
  ]);
  return (removed?.meta.changes ?? 0) > 0;
}

/** The grant a token (of any kind) belongs to, for RFC 7009 revocation by the client itself. */
export async function grantOfToken(
  db: SqlDatabase,
  hash: string,
): Promise<{ grantId: number; clientId: string } | null> {
  const row = await db
    .prepare("SELECT g.id, g.client_id FROM oauth_tokens t JOIN oauth_grants g ON g.id = t.grant_id WHERE t.hash = ?")
    .bind(hash)
    .first<{ id: number; client_id: string }>();
  return row ? { grantId: row.id, clientId: row.client_id } : null;
}

/** The connected apps, for Settings: grants under the current password with a refresh token still usable. */
export async function listGrants(db: SqlDatabase, passwordFp: string, now: number): Promise<OAuthGrantDto[]> {
  const rows = await db
    .prepare(
      "SELECT g.id, g.client_id, g.redirect_uri, g.created_at, g.last_used_at, c.name FROM oauth_grants g " +
        "JOIN oauth_clients c ON c.client_id = g.client_id WHERE g.password_fp = ? AND EXISTS " +
        "(SELECT 1 FROM oauth_tokens t WHERE t.grant_id = g.id AND t.kind = 'refresh' AND t.used_at IS NULL AND t.expires_at > ?) " +
        "ORDER BY COALESCE(g.last_used_at, g.created_at) DESC",
    )
    .bind(passwordFp, now)
    .all<{
      id: number;
      client_id: string;
      redirect_uri: string;
      created_at: number;
      last_used_at: number | null;
      name: string;
    }>();
  return rows.results.map((row) => ({
    id: row.id,
    name: row.name,
    redirectHost: redirectHost(row.redirect_uri),
    approvedAt: row.created_at,
    lastUsedAt: row.last_used_at,
  }));
}

/**
 * Housekeeping for the ten-minute sweep: expired codes and tokens; grants
 * invalidated by a password change or with nothing left to use (a code never
 * exchanged, a refresh token left to lapse); and clients nobody approved within
 * a day of registering.
 */
export async function sweepOAuth(db: SqlDatabase, now: number, passwordFp?: string): Promise<void> {
  const statements = [
    ...(passwordFp === undefined
      ? []
      : [
          db
            .prepare(
              "DELETE FROM oauth_tokens WHERE grant_id IN (SELECT id FROM oauth_grants WHERE password_fp <> ?)",
            )
            .bind(passwordFp),
          db.prepare("DELETE FROM oauth_grants WHERE password_fp <> ?").bind(passwordFp),
        ]),
    db.prepare("DELETE FROM oauth_tokens WHERE expires_at <= ?").bind(now),
    db
      .prepare(
        "DELETE FROM oauth_grants WHERE created_at <= ? AND NOT EXISTS (SELECT 1 FROM oauth_tokens t WHERE t.grant_id = oauth_grants.id)",
      )
      .bind(now - CODE_TTL_MS),
    db
      .prepare(
        "DELETE FROM oauth_clients WHERE created_at <= ? AND NOT EXISTS (SELECT 1 FROM oauth_grants g WHERE g.client_id = oauth_clients.client_id)",
      )
      .bind(now - 24 * 60 * 60_000),
  ];
  await db.batch(statements);
}
