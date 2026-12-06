# ADR-021: Cloudflare Access signs people in, and drop keeps no credentials of its own

## Status

Accepted

## Context

ADR-012 made drop's own admin token the only admin authentication, and ADR-017 gave each client
(the CLI on each machine, an MCP server on stdio) its own scoped token through a loopback login.
That put a token store, a login page, an approval page and a token list into drop, all of them at
the security boundary.

In use, the only client besides the admin app was an agent putting HTML it had written onto drop.
The CLI was mostly the place a stdio MCP server lived, and every machine needed it installed and
logged in. The owner did not want drop to hold credentials or an authentication system: before
ADR-012 the admin was decided by Cloudflare Access, which already signs people in, and the reasons
for leaving it (credentials per client, with scopes and revocation) can be met by OAuth tokens that
a person grants through Access, as a remote MCP server does in a sibling project.

## Decision

### People: Cloudflare Access

- On Workers, the admin is whoever Cloudflare Access lets through
  ([src/backend/access-auth.ts](../../src/backend/access-auth.ts)). Access protects the admin app
  (`/sites`) and the admin API (`/api`) at the edge, and the Worker verifies Access's JWT again on
  every `/api` request (signature with the team's keys, issuer, audience, expiry), so a domain that
  reaches the Worker before Access is set up stays closed.
- On `/api` the JWT is read from the `Cf-Access-Jwt-Assertion` header only. On the public side
  (`/p/:id`), which Access does not protect and where that header is absent, the admin is
  recognized by verifying the `CF_Authorization` cookie, and only by the verification: a cookie
  that does not verify is a visitor.
- Without a valid team domain and audience, nobody is the admin: `/api` answers 503 and `/p/` sees
  only visitors. The deploy config refuses to build without them
  ([scripts/deploy-config.ts](../../scripts/deploy-config.ts)).
- The admin's View tokens last as long as the Access session (ADR-002).
- drop's requirement that the admin's cookie be HttpOnly and `SameSite=Strict` (ADR-009) now
  applies to the Access application's cookie. It is a setting of the Access application that the
  Worker cannot check, so a deployment must set it; the path restriction of the cookie must stay
  off, or the cookie never reaches `/p/`.

### No credentials in drop

- drop issues no tokens and stores no credentials: no admin token, no client tokens, no login or
  approval page on Workers. The tables of ADR-017 are dropped.
- There is no CLI and no binary to distribute. drop is reached through the admin app and, for
  agents, through an MCP server that is a client of the admin API (ADR-011).

### What a caller may do

- Every admin API route still declares the scope it needs
  ([src/middleware/scope.ts](../../src/middleware/scope.ts)); the scopes are those in
  [shared/api.ts](../../shared/api.ts). The admin may do everything. A caller with scopes is an
  agent holding an OAuth token from the MCP server, and may do only what its scopes allow.
- The preview and history-preview URLs stay for the admin only: their View tokens outlive a share
  link, and would let `read` do what `publish` is for.

### drop serve: development only

- `drop serve` runs drop on 127.0.0.1 with the Bun backend for development and tests. Its only way
  in is a one-time URL it prints, which sets an HttpOnly, `SameSite=Strict` session cookie
  ([src/backend/serve-auth.ts](../../src/backend/serve-auth.ts)). There is no token to enter. The
  rest of ADR-009's boundary holds: the admin is decided by credentials, never by where a request
  comes from, and `drop serve` refuses a Host that is not local.

This replaces, in ADR-009's "The admin is decided by credentials", the items on a browser entering
the token at `/login`, the minimum token length and the fixed expiry of View tokens (which now
holds only in `drop serve`), and in its Consequences the item "Workers and `drop serve` share one
token implementation". It replaces, in ADR-011's Decision, the item "The CLI offers operations on
drop's resources ...", and in its Consequences, "An agent needs the CLI (or the MCP server) and
credentials for it".

## Alternatives

- Keeping drop's own tokens (ADR-012, ADR-017): drop keeps a credential store, a login and an
  approval flow at the security boundary for one person's use.
- Passing an Access token to a CLI with `cloudflared access`: needs the CLI and `cloudflared` on
  every machine, and does not work for clients that cannot run commands (claude.ai, phones).
- An Access service token for agents: it can do everything and lives in environment variables;
  the owner would handle a secret by hand.

## Consequences

- The strength of admin authentication rests on Cloudflare Access and its policy, and on the
  Worker's verification behind it. A deployment needs an Access application whose settings (the
  cookie above) are kept by hand.
- When the Access session has expired, `/p/` shows a private Site as missing (404) rather than
  sending the browser to sign in; opening the admin app signs in again.
- Removing someone from the Access policy stops their browser at once, but tokens issued to agents
  last until they expire or are deleted; revoking them is a separate step of the MCP server.
- Adding a client means adding it to the MCP server or the admin app, on top of the admin API.
