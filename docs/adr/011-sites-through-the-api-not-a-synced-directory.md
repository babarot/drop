# ADR-011: Sites are managed through the API, not a synced directory

## Status

Accepted
Partly replaced by ADR-018
Partly replaced by ADR-019
Partly replaced by ADR-021

## Context

ADR-006 made a sync directory the way to put Sites on drop: each folder was a Site, `drop watch`
pushed changes, and `drop pull` brought down what other machines had pushed. ADR-007 added the
Synced version and the three-way comparison that kept push and pull from overwriting each other.

In use, this turned out to fit agents poorly:

- Every machine needed `drop login` and a resident `drop watch` before an agent could put anything
  on drop.
- The agent's side of the interface was "write files that follow the directory's rules". Whether a
  push went through, and the URL of the Site, never came back into the conversation.
- The sync machinery (the Synced version, three-way comparison, conflicts, detached Sites, the
  defensive file reads) was most of the CLI, and every new feature had to be weighed against it.

Agents such as Claude Code and Codex call commands and MCP tools well, and they work best when an
operation answers with its result. drop already has an admin API covering what the CLI did
(creating a Site from Objects and a tree, committing with `base`, listing, downloading files).

## Decision

- The admin API is the only way a client changes drop. The admin app, the CLI and any MCP server
  are clients of that API; none of them reads or writes the database or the Object store directly.
- There is no sync directory. The CLI does not watch, push or pull folders, and keeps no per-Site
  state. A Site lives on drop; a client fetches it when it needs the files and sends a change when
  it has one.
- The CLI offers operations on drop's resources (Sites, Folders) and prints their results. An MCP
  server, when added, offers the same operations and reuses the CLI's client and credentials rather
  than talking to drop by a separate path.
- A commit that names a `base` Version is refused with 409 when the Site has moved past it
  (`PUT /api/sites/:id/tree`, enforced in the same batch as the commit). A client that edits a Site
  sends the Version it started from as `base`, never the latest Version fetched just before
  sending: that would turn every stale edit into a silent overwrite.

## Alternatives

- Keeping the sync directory alongside the new CLI: two ways to change the same Site, each with
  its own conflict rules, for one user. The sync side was the part that made features expensive.
- A remote MCP server instead of a local one: it needs its own OAuth authorization server and
  cannot read the user's files. It may be added later for clients that cannot run local commands;
  it would be another client of the same API.

## Consequences

- An agent needs the CLI (or the MCP server) and credentials for it, not a configured directory
  and a resident process.
- Files on the user's machine are no longer a copy of drop. Editing a Site starts by downloading it,
  and nothing keeps a local folder up to date.
- Whatever a client needs must exist in the API first; a feature that only one client can reach
  is a gap to close in the API.
- Two clients editing the same Site are kept apart only by `base`. A client that cannot tell which
  Version it started from must not guess one.
