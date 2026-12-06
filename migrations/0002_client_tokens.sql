-- Client tokens: one per client (a CLI on one machine, an MCP server), each with its own scopes,
-- revoked one by one from the admin app. Only the SHA-256 of a token is stored
CREATE TABLE tokens (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  token_hash TEXT NOT NULL UNIQUE,
  -- Space-separated, from read, write, publish and delete
  scopes TEXT NOT NULL,
  created_at TEXT NOT NULL,
  last_used_at TEXT
);

-- One-time codes of the browser login. The admin's approval writes one; the client's exchange uses
-- it up (used_at) and gets a token. Only the SHA-256 of a code is stored
CREATE TABLE auth_codes (
  code_hash TEXT PRIMARY KEY,
  -- The hex SHA-256 of the client's verifier
  challenge TEXT NOT NULL,
  name TEXT NOT NULL,
  scopes TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);
