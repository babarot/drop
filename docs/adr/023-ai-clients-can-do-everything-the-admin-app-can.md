# ADR-023: AI clients can do everything the admin app can

## Status

Accepted

## Context

ADR-022 gave AI clients a remote MCP server whose tokens held `read` and `write` only: deleting a
Site, making it public or private, and issuing share links stayed with the person in the admin app,
because a deletion cannot be undone and the other two let others read a Site.

In use, the owner asks the AI client for the whole job, including cleaning up: deleting Sites and
files that are no longer needed, publishing one, sharing one. Sending the owner to the admin app for
those steps breaks the job in two. The owner is drop's only user, and decided that an AI client
should be able to do everything the admin app can.

The MCP tools also lacked what the admin API already had: searching with paging, Folders, versions,
restoring, and reading a file. Listing every Site at once no longer fit in a tool result once there
were a few hundred Sites.

## Decision

- An MCP client's token can hold every scope of the admin API (`read`, `write`, `publish`,
  `delete`), and a person approving a connection grants all four. The consent page names the
  powers that matter most: deleting Sites with all their versions, which cannot be undone, and
  making Sites public or issuing share links that let anyone read them
  ([src/mcp/authorize.ts](../../src/mcp/authorize.ts)).
- The tools cover what the admin app does through the admin API, and call it in process as before,
  so each route's own scope check still decides ([src/mcp/server.ts](../../src/mcp/server.ts)). The
  routes that exist only for the browser's iframe (the preview and history URLs, `sessionOnly`)
  stay closed to MCP clients; reading a file is a tool of its own instead.
- A connection approved under ADR-022 keeps the scopes it was granted. A tool that needs more says
  so and asks for the connection to be approved again; scopes are never widened without consent.
- drop does not make the client confirm a deletion or a publication. Each tool says what it does in
  the MCP tool annotations, read-only, destructive (deleting, publishing and sharing) or neither,
  and its description asks the model to confirm with the person first. Whether the client asks the
  person before a call is the client's setting and the person's, not drop's guarantee.
- A tool that acts on many Sites at once goes through one API request for all of them, not one per
  Site: one MCP call runs in one Worker request, and Workers Free allows few database queries per
  request.
- A list of Sites is returned a page at a time, with the fields an AI client needs to pick one.
- A tool may return the text of one file, within a size small enough for a tool result, so an AI
  client can read a page without a download. Other files still travel through one-time URLs.
- The rest of ADR-022 holds: the loopback-only redirect default, one-time URLs for files, and a
  base for every change.

This replaces two rules of ADR-022. In its section "What an AI client may do", the first rule: "An
MCP client's token carries at most `read` and `write`, whatever it asks for. ... There are no tools
for them." In its section "Files travel through one-time URLs", the exception in the first rule
widens from "a single HTML page as an argument" to that and the text of one file returned by a
tool.

## Alternatives

- Keep deleting, publishing and sharing in the admin app (ADR-022): breaks the owner's tasks in two.
- A confirmation link to the admin app that the person clicks for each deletion or publication:
  safer, but the owner chose to let the AI client finish the job.
- Delete into a trash that can be emptied later: a feature of its own, not needed for this decision.
- Letting the person pick scopes per connection: one user, who decided to grant all of them.

## Consequences

- A token can now destroy content past recovery and expose private Sites. Losing one, or a client
  misbehaving, costs more than under ADR-022; the loopback-only redirect default and revoking grants
  in KV (README) matter more.
- The same token reads Sites' HTML and can publish and delete. Text in a saved page could steer an
  AI client into publishing a private Site or deleting one; the client's confirmation setting is the
  remaining guard.
- A new admin API feature should get a tool too, with its annotation set, or the MCP server falls
  behind the admin app again.
- A tool that touches many Sites needs an API route that handles them in one request.
