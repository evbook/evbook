-- OAuth 2.1 for the MCP server (src/api/oauth.ts, docs/mcp.md). EVBook is its
-- own authorization server: one owner, one password, and these three tables.
-- Created whether or not MCP is turned on, so turning it on later needs no
-- migration; with it off nothing reads or writes them.

-- The apps that asked to connect: registered with POST /oauth/register, or
-- known by the URL of their metadata document (then `client_id` is that URL).
-- A client is only a name and where it may be sent back to; it holds no secret.
CREATE TABLE oauth_clients (
  client_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  redirect_uris TEXT NOT NULL,          -- JSON array of exact URIs
  kind TEXT NOT NULL CHECK (kind IN ('registered', 'metadata')),
  fetched_at INTEGER,                   -- metadata documents: when last read
  created_at INTEGER NOT NULL
);

-- One per approval on the consent page. `password_fp` ties it to the password
-- it was approved under (core/crypto.ts `passwordFingerprint`), so changing
-- APP_PASSWORD disconnects every app at once. `redirect_uri` is the URI the
-- owner actually approved, so Settings shows that host even when a client
-- registered several.
CREATE TABLE oauth_grants (
  id INTEGER PRIMARY KEY,
  client_id TEXT NOT NULL REFERENCES oauth_clients(client_id) ON DELETE CASCADE,
  password_fp TEXT NOT NULL,
  redirect_uri TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);

-- Codes, access tokens and refresh tokens, by the SHA-256 of their value: the
-- values themselves are never stored. A used code or refresh token stays until
-- it expires, so that presenting it again can be recognised as a replay.
CREATE TABLE oauth_tokens (
  hash TEXT PRIMARY KEY,
  grant_id INTEGER NOT NULL REFERENCES oauth_grants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL CHECK (kind IN ('code', 'access', 'refresh')),
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  code_challenge TEXT,                  -- codes only: the PKCE S256 challenge
  redirect_uri TEXT                     -- codes only
);

CREATE INDEX oauth_tokens_grant ON oauth_tokens (grant_id);
CREATE INDEX oauth_tokens_expiry ON oauth_tokens (expires_at);
