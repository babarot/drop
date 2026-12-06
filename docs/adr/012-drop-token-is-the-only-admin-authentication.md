# ADR-012: drop's own token is the only admin authentication

## Status

Superseded by ADR-021

## Context

ADR-009 made admin authentication swappable on Workers: `AUTH = "access"` used Cloudflare Access,
`AUTH = "token"` used drop's own token, and `drop serve` always used the token.

Clients now change Sites only through the admin API (ADR-011), and the CLI (and later an MCP server)
is the main client besides the admin app. Access can let such a client through only with a service
token, which lives in Cloudflare: drop cannot give it a narrower scope than "admin", list it next to
the other credentials, or revoke it from the admin app. Credentials per client, with scopes and
revocation, have to be drop's own whichever way the browser signs in. Keeping Access as well would
leave two implementations of who the admin is, each to be reasoned about at the security boundary.

## Decision

- Admin authentication on Workers is drop's own token (`src/backend/token-auth.ts`), as it already
  is in `drop serve`. There is no `AUTH` setting and no Cloudflare Access integration. This replaces
  the section "The instance says which authentication it uses" of ADR-009, and in its Consequences
  the sentence "the maintainer's instance keeps Access" and the item on how `drop login` tells a
  service token from the admin token; the rest of ADR-009
  (the admin is decided by credentials, never by where a request comes from; the strict session
  cookie; the minimum token length; `drop serve` binding to 127.0.0.1) stays in force.
- Missing or too short secrets still fail closed: nobody is the admin and `/api/*` answers 503.
- Local development and tests keep their own stand-ins for the admin
  ([src/middleware/admin.ts](../../src/middleware/admin.ts)); they are chosen only by `ENVIRONMENT`
  and never in a deployment.

## Alternatives

- Keeping Access as an option: the instance that used it could keep an edge in front of the admin,
  but the CLI and MCP paths would still need drop's own credentials, so both implementations would
  stay.
- Access in front of drop's token (both at once): the CLI would need a service token and drop's
  token together, and the admin app would sign in twice.

## Consequences

- The strength of admin authentication rests on drop's implementation alone; nothing at the edge
  checks a request before the Worker does.
- A deployment needs only `DROP_ADMIN_TOKEN` and `DROP_SESSION_SECRET` as Worker secrets for the
  admin; there are no Access settings to keep in step.
- Credentials per client (scopes, revocation) are built on drop's token store, not on an identity
  provider.
