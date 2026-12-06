# ADR-016: The API's shapes and its client live in shared/

## Status

Accepted

## Context

The admin API (ADR-011) has several clients: the admin app today, and the CLI and an MCP server to
come.
The request and response types were written twice, once for the Worker and once for the admin
app, and every route checked its body by hand. The admin app's calls to the API lived in the app,
so the CLI would have needed its own copy of each route's URL, method and body.

`shared/` already holds definitions both runtimes import (the security headers, the Path rules,
the menus).

## Decision

- The shapes of the admin API's requests and responses are defined once, as zod schemas in
  [shared/api.ts](../../shared/api.ts). The Worker validates request bodies with them, and every
  client takes its types from them. An MCP server's tool arguments are to be built from the same
  schemas.
- The schemas check shape only. Rules that need more than the value (normalizing Paths, size
  limits, whether a Folder exists, whether `base` is the latest Version) stay in the Worker, which
  never trusts a client's checks.
- There is one client of the admin API, [shared/client.ts](../../shared/client.ts), with the tree
  sender [shared/upload.ts](../../shared/upload.ts). A client passes in only what differs between
  them: where drop is, the credential it sends, and what to do on 401. Every request carries the
  CSRF header, so no caller can forget it.
- The client does not validate responses. The server is the source of the shapes, and the admin
  app does not ship zod for it.
- Not shared: what is particular to one client stays with it. In the admin app, how a Folder
  selection becomes a query and how a free Source name is picked (ADR-014); in the CLI, how a Site
  name becomes an id.

## Alternatives

- Hono's RPC client (`hc`), with types inferred from the routes: it ties the client's types to the
  Worker's route code, so the admin app and the CLI would compile against server modules, and it
  gives no schema to build MCP tool arguments from.
- An OpenAPI document with generated clients: a build step and a second source of truth for one
  API with a handful of clients, all in this repository.

## Consequences

- A change to a route's body or response is made in `shared/api.ts` first; the Worker and every
  client built on the shared client then fail to compile where they disagree.
- `shared/` must stay free of runtime-specific APIs (DOM, Workers bindings, Bun), since all three
  build it.
- zod is a dependency of the Worker and the CLI.
