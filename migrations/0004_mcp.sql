-- The remote MCP server (ADR-022).

-- One-time URLs a tool hands to an AI client: to send files that create a Site or make a new
-- version of one, or to fetch a version's files. Only the SHA-256 of the URL's token is stored
CREATE TABLE transfer_tickets (
  id_hash TEXT PRIMARY KEY,
  -- create, upload or download
  kind TEXT NOT NULL,
  -- upload and download: the Site. download: the version to send. upload: the base
  site_id TEXT,
  version INTEGER,
  -- create: the Source name and the Folder of the new Site
  source_name TEXT,
  folder_id TEXT,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL,
  used_at TEXT
);

CREATE INDEX transfer_tickets_expires_at ON transfer_tickets (expires_at);

-- MCP clients a signed-in person has authorized. The token endpoint answers only these, so an
-- unauthenticated request cannot make the server fetch a client metadata document of its own
CREATE TABLE mcp_clients (
  client_id TEXT PRIMARY KEY,
  authorized_at TEXT NOT NULL
);
