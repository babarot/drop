# ADR-014: Source names are unique

## Status

Accepted

## Context

A Site's Source name is the name of what was dropped, without its extension. It was used to match a
re-drop and as the download name, and it was not unique: dropping a file whose name was already
taken offered "create new", which made a second Site with the same Source name.

The CLI (ADR-011) and an MCP server name Sites in commands that agents and the admin write
(`drop site edit <name>`). A name that can refer to two Sites makes such a command ambiguous, or
makes every client ask which one was meant.

## Decision

- No two Sites have the same Source name. The database enforces it
  ([migrations/0001_init.sql](../../migrations/0001_init.sql)), and creating a Site with a taken name
  answers 409.
- A replace does not change the Source name, as before.
- The admin API addresses Sites by id. Turning a name into an id is the client's job, through the
  exact-name lookup of the Site list.
- When the admin app creates a new Site from a drop whose name is taken (the admin chose "create
  new"), it picks the first free name of the form `{name}-2`, `{name}-3`, and so on, instead of
  failing.

## Alternatives

- Names unique per Folder: Folders are an organizing shelf of the admin app (glossary), and a CLI
  command would then need the Folder as well as the name.
- Keeping names free and letting clients choose among matches: every client would need the same
  prompt, and an agent cannot answer one.

## Consequences

- Copying Sites from an instance where names repeat has to rename the repeats.
- A feature that renames Sites must answer 409 for a taken name as create does.
