# ADR-020: drop mcp leaves deleting and publishing to the user

## Status

Superseded by ADR-022

The stdio MCP server was removed with the CLI (ADR-021). Its rule that an AI client cannot delete, publish or share carries over to the remote MCP server.

## Context

ADR-011 makes the CLI and an MCP server clients of the admin API, and ADR-017 gives each client its
own token with scopes. The MCP server (`drop mcp`, in the CLI binary, on stdio) is driven by an
agent: the user asks for a result, and the agent chooses the calls. A call the agent gets wrong
should be one the user can walk back.

Two kinds of call cannot be walked back. Deleting a Site or a Folder removes it with its versions.
Publishing a Site, or issuing a share link for it, lets other people read it, and what they read
cannot be taken back by making the Site private again.

## Decision

- `drop mcp` offers no tool that deletes, and no tool that publishes or makes a Site private
  ([cli/mcp.ts](../../cli/mcp.ts)). The user does those in the admin app or with the CLI.
- The one exception is `share_site`, which issues a share link. The API requires the `publish`
  scope for it, so it works only when the user has given the MCP server's token that scope on
  purpose (by setting `DROP_TOKEN`, or by logging in the CLI with it).
- When `drop mcp` has no token, or its token was revoked, a tool call starts the same browser login
  as `drop auth login` (ADR-017) and returns the approval page to the agent for the user to open.
  This login asks for `read` and `write` only.
- A tool that changes a Site's files takes `base` as a required argument (ADR-018); the server does
  not fill it in with the latest version.

## Alternatives

- Tools for every CLI command, limited only by the token's scopes: the scopes are chosen at login,
  usually once per machine for the CLI, and the CLI wants `publish`. The MCP server reuses the CLI's
  login, so the scopes alone would hand an agent what the user gave their own terminal.
- A confirmation inside the tool (a second call with a confirm flag): the agent makes both calls,
  so it confirms nothing the user saw.

## Consequences

- An agent cannot finish "make this public" on its own; it has to tell the user what to run.
- A new tool that deletes, publishes or otherwise lets others read a Site needs a new ADR.
- The MCP login stores its token as the machine's login to that drop, so the CLI then has `read`
  and `write` only, until it logs in again with more scopes.
