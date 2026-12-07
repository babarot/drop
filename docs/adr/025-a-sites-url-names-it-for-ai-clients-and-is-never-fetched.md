# ADR-025: A Site's URL names it for AI clients, and is never fetched

## Status

Accepted

## Context

People share drop pages by URL: they paste `/p/<id>`, a file under it, a share link or a history
preview into a conversation with an AI client and ask about the page. The MCP tools took a Site's
id or Source name only, so the client had to find the id itself, or open the URL with a web fetch.
A web fetch does not work for drop: a private Site answers the same 404 as a missing one, and a
public Site's main URL answers only the frame around the sandboxed page.

The URL already holds what a tool needs: the Site's id, and for some forms a Path, a Version and a
token. Source names were any non-empty string, so a Site could be named like another Site's URL.

## Decision

- Every MCP tool that takes a Site takes a Site URL in its place. The server reads the URL as text
  and never opens it: no request leaves the server because of a URL a client sent.
- Only a URL whose origin is drop's own (`DROP_ORIGIN`) names a Site. Any other URL is refused, not
  looked up as a name, and nothing is read from it.
- A token in the URL (a share link's, a preview's) is dropped, not checked. What the client may read
  is decided by its own access, the same as for an id. A URL never gives more than the id would:
  a client that may not read a Site cannot read it by pasting a share link.
- A URL that names a file or a history preview's Version also picks that file and Version, in the
  tools that take them (reading a file, downloading, restoring), unless the client names another.
  A path is read by the same rules as delivery reads it
  ([src/lib/delivery.ts](../../src/lib/delivery.ts)).
- A reference that starts with `http://` or `https://`, in any case, is always a URL, never a
  Source name. To keep that unambiguous, a Source name cannot start with either, on every way of
  creating a Site ([shared/api.ts](../../shared/api.ts)). This adds to ADR-014 and replaces none
  of it.
- The parsing lives in [src/lib/site-url.ts](../../src/lib/site-url.ts) and is tested in
  [test/site-url.test.ts](../../test/site-url.test.ts); the tools' handling of URLs in
  [test/mcp/server.test.ts](../../test/mcp/server.test.ts).

## Alternatives

- A tool that opens a URL (`open_url`): the server would make requests to addresses a client
  chose, and a public drop URL would answer the frame, not the page.
- Leaving it to the model to cut the id out of the URL: every client would have to know drop's URL
  forms, and a history preview's Version or a file's Path would be lost.
- Looking up a URL as a Source name first, then as a URL: a Site named like another Site's URL
  would make a tool, deleting included, act on the wrong Site depending on which lookup ran first.
- Checking the token instead of dropping it: it would only narrow what the client already may read,
  and add a path where a token's validity could be probed.

## Consequences

- A new URL form of drop (a new route under `/p/:id`) is a reference to a Site only once the parser
  knows it; until then a tool refuses it.
- A Source name that starts with `http://` or `https://` can no longer be created. A Site that had
  one before would have to be renamed; none did when this was decided.
- A URL of another drop deployment (another origin) is refused, even when the same Site exists
  there.
