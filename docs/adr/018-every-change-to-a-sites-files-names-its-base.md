# ADR-018: Every change to a Site's files names its base

## Status

Accepted

## Context

ADR-011 refuses a commit whose `base` Version is no longer the latest, but `base` was optional:
replacing the whole tree or the Entry without it committed on top of whatever was there. The admin
app sent no `base` on a replace, and a CLI or an agent that forgot it would overwrite a Version it
never saw, with nothing to tell the user. Every Site response did not carry its current Version
either, so a client could not always know what to send.

## Decision

- Every request that commits a new Version of an existing Site from content the client sends names
  the Version it started from as `base`: replacing the tree (`PUT /api/sites/:id/tree` without
  `create`), changing part of it (`PATCH /api/sites/:id/tree`) and replacing the Entry
  (`PUT /api/sites/:id/file`). Without `base` the request is refused with 400; with a stale one,
  409, and nothing is committed. The schemas are in [shared/api.ts](../../shared/api.ts).
- Creating a Site takes no `base`.
- Every Site response carries the number of the current Version (`version` in `SiteMeta`), so a
  client always has a `base` for its next change.
- Restore takes no `base`. It names the Version to go back to, its result is a new Version, and
  the Version it replaces stays in the history.
- Changing a Site's metadata (`PATCH /api/sites/:id`: Folder, visibility) takes no `base`; it does
  not touch the files.

This replaces, in ADR-011's Decision, "A commit that names a `base` Version is refused with 409
when the Site has moved past it": every such commit names one. ADR-011's rule that a client sends
the Version it started from, never the latest Version fetched just before sending, still holds; the
one exception is a user who asks to overwrite, below.

## Alternatives

- Keeping `base` optional and leaving it to clients: a client that leaves it out gets no error, so
  the mistake shows only when someone's change is gone.
- A `force` flag on the request: the client can already send the latest Version as `base` when the
  user asks to overwrite. A flag would be a second way to say the same thing.

## Consequences

- The admin app sends the Version it showed the user; a list that is out of date makes a replace
  fail with 409 rather than overwrite.
- A client that overwrites on the user's request fetches the latest Version and sends it as `base`;
  it must not do so on its own.
- A new route that commits a Version from client content must take `base` the same way, and its
  test must show the 400 and the 409.
