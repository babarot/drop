# ADR-022: AI clients use a remote MCP server, and send and fetch files through one-time URLs

## Status

Accepted
Partly replaced by ADR-023

## Context

The owner's main use of drop is an AI client (Claude Code, Codex) putting HTML it has written onto
drop instead of into a chat artifact, and changing it later. ADR-021 removed the CLI and its stdio
MCP server, and left drop with no credentials of its own: people sign in through Cloudflare Access.
An AI client needs a credential that a person grants and can take back, without a secret pasted into
a conversation.

A sibling project (r2-image-hosting, its ADR-001) solved the same problem for image uploads: a
remote MCP server on a host of its own, the Worker as an OAuth authorization server whose
authorization endpoint sits behind Access, clients registered through Client ID Metadata Documents
(CIMD), and files sent to one-time URLs with curl, since a remote server cannot read the client's
files. That design was tried with Claude Code, Codex and claude.ai.

drop differs in what a token can do. An image upload token there can only add images. Here, reading
and writing reach every Site, private ones included, and a Site keeps a fixed number of versions, so
enough new versions push the original content out for good.

The account runs on Workers Free: little CPU time per request and a limited number of calls to R2
and D1 per request.

## Decision

### The MCP host

- AI clients reach drop through a remote MCP server served by the same Worker on a host name of its
  own. That host serves only the MCP endpoint, the OAuth endpoints and the one-time URLs; the admin
  app, `/api` and delivery are never served on it, and these are never served on the admin host.
  Every request reaches the Worker first, and the host decides ([src/index.ts](../../src/index.ts)).
- MCP is optional: without its settings the MCP host is not served at all
  ([scripts/deploy-config.ts](../../scripts/deploy-config.ts)).

### OAuth, as in r2-image-hosting's ADR-001

- The Worker is the OAuth authorization server ([src/mcp](../../src/mcp)). Its authorization
  endpoint is behind an Access application of its own, and the Worker verifies the Access token
  again. Only a person (an Access token with an email) can authorize a client; a service token
  cannot.
- No unauthenticated request writes to or deletes from the OAuth store (KV). The token endpoint is
  screened before the OAuth library sees it: it answers only clients a signed-in person has
  authorized, and refuses client assertions and client secrets. Deletes of the library's copies of
  client metadata documents are dropped, and no copy is kept.
- Clients register only through CIMD. Dynamic Client Registration is not offered.
- Every authorization shows the Worker's own consent page, which says what the client will be able
  to do. Consent is never remembered.
- Authorization codes go only to redirect URIs on the server's list. The default list is loopback
  addresses only, unlike r2-image-hosting, which also allows claude.ai's callback. With CIMD every
  claude.ai user presents the same client, so the consent page cannot tell the owner's connection
  from one an attacker started from their own claude.ai account and got the owner to approve; here
  that attacker would read every private Site and could overwrite every Site past recovery. A code
  sent to a loopback address reaches the owner's own machine whoever started the flow. A deployer
  who wants claude.ai or a phone adds the callback to the list and accepts that risk.

### What an AI client may do

- An MCP client's token carries at most `read` and `write`, whatever it asks for. It can
  create Sites, send new versions, read Sites and their files, and put Sites in Folders. Deleting,
  making a Site public or private, and issuing share links stay with the person in the admin app: a
  deletion cannot be undone, and the other two let others read a Site, which is the owner's call.
  There are no tools for them.
- Every tool calls the admin API in the same Worker as the OAuth client, with the token's scopes, so
  ADR-011 holds and each route's scope check applies. The scopes are never taken from a request
  header ([src/lib/in-process-client.ts](../../src/lib/in-process-client.ts)). A one-time URL
  runs on its own after the tool returns, so a tool issues one only for what the token's scopes
  allow: a URL that creates a Site or makes a version only for a token with `write`.
- A change names its base (ADR-018). A client keeps the version it got from `get_site` or
  `download_site` and sends it with the change; a stale base is refused and the client starts over.

### Files travel through one-time URLs

- A Site's files do not travel through MCP, with one exception: a tool that creates a Site or
  makes a version accepts a single HTML page as an argument, for a page the model has just written.
  Otherwise a tool returns a URL that works once and expires soon, and the client sends or fetches
  the files with an ordinary HTTP request to it. What the URL does (create a
  Site with a given name and Folder, make a new version of a Site on a given base, or send a given
  version) is fixed when it is issued, and only a hash of its token is stored.
- The URL is the request's only credential: requests that browsers mark as their own are refused,
  and an upload's declared size is checked before the URL is used up and before the body is read.
- The archive is a tar, gzipped or not, and one HTML file can be sent as it is
  ([src/lib/tar.ts](../../src/lib/tar.ts)). tar needs no checksum of the content, and gzip runs in
  the runtime's own compression streams, which keeps unpacking within the CPU time of Workers Free.
  A download is built by one admin API route that lists the version's files in one query, so the
  number of database queries does not grow with the files (Workers Free allows few per request).
- What one request may carry is a constant smaller than a Site's own limits, set by what one
  request can unpack, hash and store on Workers Free. It is checked while the archive is unpacked,
  so a small archive that expands to a large one is stopped. A Site beyond it is refused with a
  message that says so, and the person uses the admin app instead.

This replaces, in ADR-004's "Upload is 'place the objects, then settle the list'", the sentence
"Zips are also extracted in the browser, so that the Workers request body and memory limits do not
bound the size of an archive", for the MCP server's archives, which the Worker unpacks within the
limit above. The admin app still unpacks zips in the browser.

## Alternatives

- zip as the archive: it is what people know, but unpacking it in the Worker means inflate and
  CRC-32 in JavaScript, beyond Workers Free's CPU time for archives of a useful size.
- Sending every file as tool arguments: the model would have to print every byte, binary files
  included, and a remote server cannot read local files.
- R2 presigned URLs: reusable until they expire, no size cap, and the upload would skip the API's
  checks.
- claude.ai's callback on the default list: see the redirect rule above.
- A stdio MCP server with a CLI (ADR-020): needs an installed CLI on every machine and drop's own
  tokens (ADR-021).

## Consequences

- An MCP deployment needs a second host name, a KV namespace and a second Access application on that
  host's authorization endpoint, all set up by hand.
- The owner sees a consent page on every new connection, and must deny connections they did not
  start.
- Removing someone from the Access policy stops new sign-ins but not tokens already issued; revoking
  them means deleting their grants from KV, a documented step.
- A client uploads only from where it can run an HTTP request (curl and tar on the owner's machine).
- Large Sites made in the admin app can be read and changed by an AI client only within the
  per-request limit; raising it means a paid Workers plan or a different transfer.
- A client that cannot use CIMD cannot connect.
