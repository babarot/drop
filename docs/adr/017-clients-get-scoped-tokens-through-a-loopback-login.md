# ADR-017: Clients get their own scoped tokens through a loopback login

## Status

Superseded by ADR-021

## Context

Clients other than the admin app (the CLI on each machine, an MCP server) reached the admin API
with the admin token as `Authorization: Bearer` (ADR-009). Every client then held the one secret
that can do everything, a leaked copy could not be revoked without changing it everywhere, and an
agent driving an MCP server could delete Sites or publish private ones.

ADR-009 had not taken a login in which the CLI opens a URL for a remote instance, because it
needed a table of used codes. Client tokens need a table anyway.

A device-code login (the CLI asks the server for a code, the admin enters it, the CLI polls) was
also considered. Issuing the code is a write that needs no credential, and an attacker can issue
one and get the admin to approve it from a link; the attacker's polling then receives the token.

## Decision

### Client tokens

- Each client has its own token, with a name and a set of scopes, revocable on its own from the
  admin app. Only the SHA-256 of a token is stored ([migrations/0002_client_tokens.sql](../../migrations/0002_client_tokens.sql)).
- The scopes are `read`, `write`, `publish` and `delete`, defined in
  [shared/api.ts](../../shared/api.ts). `publish` is separate because it lets others read a Site;
  `delete` is separate because a deletion cannot be undone.
- Every admin API route declares what it needs next to its definition
  ([src/middleware/scope.ts](../../src/middleware/scope.ts)). A browser session may do everything.
- Some routes are for the browser session only, and a client token gets 403 there whatever its
  scopes: listing and revoking tokens and approving a login (a token that could do these could give
  itself more scopes), and the preview and history-preview URLs, whose View tokens outlive a share
  link and would let `read` do what `publish` is for.
- The admin token is accepted only at `/login`, never as Bearer. A Bearer header is judged on its
  own: a bad token is refused even when a session cookie comes with it.
- The admin is still decided by credentials, never by where a request comes from, and a client
  token never makes its holder the admin on the public side (`/p/:id`). The rest of ADR-009's
  "The admin is decided by credentials" stands.

### The browser login

- The client waits on `127.0.0.1` and makes a verifier; the approval page in the admin app shows
  the client's name, its scopes and a short code the client also prints, so the admin can tell
  their own client from someone else's link. The code is derived from the challenge, so a link
  cannot show a code of its choosing.
- Approving needs the browser session and the CSRF header. It stores a one-time code bound to the
  SHA-256 of the verifier, with a short expiry, and sends the browser to
  `http://127.0.0.1:<port>/callback`. The server builds that address; a client cannot name another
  host.
- The exchange of the code and the verifier for a token is the only admin API route that takes no
  credential ([src/routes/auth.ts](../../src/routes/auth.ts)). It uses up the code before checking
  the verifier, so a code works once, and it adds at most one token per approval: a caller without
  a credential cannot add rows of its own.
- `drop serve` makes one client token for the CLI on its machine when it starts (`read`, `write`,
  `publish`) and keeps it in its data directory, so the CLI and tests reach a local drop without a
  browser. Workers has no such path.

This replaces, in ADR-009's "The admin is decided by credentials", the item "The CLI sends the
admin token as `Authorization: Bearer`", and in its Consequences, the option not taken "a login
where the CLI prints a one-time URL for remote instances too".

## Alternatives

- A device-code login: see Context.
- Issuing the token at approval and handing it over at the exchange: the token would wait in the
  database in plain text until the client came for it.
- Scopes per Site or per Folder: no client needs them yet, and the four scopes decide what an agent
  can do that cannot be taken back.

## Consequences

- `publish` decides which Sites anyone can read; it does not guard what a published Site contains.
  A token with `write` can change a published Site's files, and with `read` it could copy a private
  Site's files into one. This is accepted: changing a published page is the main thing a client is
  for, and requiring `publish` for it would give every such client `publish` anyway.

- A new admin API route must declare a scope or `sessionOnly`; a route that hands out a View token
  must not be reachable with `read` alone.
- A lost device is handled by revoking its token in the admin app; the admin token stays the same.
- The exchange route is reachable without a credential and must keep adding nothing beyond the one
  token an approval allows.
