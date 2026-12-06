-- drop no longer issues its own tokens: people sign in through Cloudflare Access, and AI clients
-- get OAuth tokens from the MCP server, which are not stored here
DROP TABLE auth_codes;
DROP TABLE tokens;
