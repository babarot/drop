# ADR-019: A downloaded directory remembers its base in a marker

## Status

Deprecated

The CLI that wrote and read the marker was removed (ADR-021). Every change still names its base (ADR-018).

## Context

An edit names the Version it was made on (ADR-018), and ADR-011 forbids a client from sending the
latest Version fetched just before sending. A user or an agent who downloads a Site, works on it
and sends it back later has to carry that Version from the download to the edit. Asking them to
note it and pass `--base` every time would make the safe path the tedious one, and the tedious path
is the one that gets skipped with `--force`.

ADR-011 also took away the sync directory: the CLI does not watch, push or pull folders, and keeps
no per-Site state.

## Decision

- `drop site download` and `drop site create` from a directory write a marker into the directory,
  `.drop-site.json`, holding the drop's URL, the Site's id and the Version the files are based on
  ([cli/local.ts](../../cli/local.ts)). `drop site upload` of that directory takes the Site and its
  `base` from the marker, and rewrites the marker with the new Version after the edit succeeds.
- The marker is the only thing that ties a directory to a Site. It is a file the user holds next
  to the files it describes; the CLI's own configuration keeps no per-Site state. Nothing reads or
  writes it except the commands named above, nothing watches the directory, and a stale marker
  makes an edit fail with 409, never succeed on top of the wrong Version. For that, a download
  goes only into a new or empty directory: downloading over a working copy would put the latest
  Version in the marker next to files that were not based on it.
- Hidden files (a path segment starting with a dot) are never sent, so the marker never becomes
  part of a Site, and neither do `.git` or editor files.
- An upload of a single file has no marker and needs `--base`. `--force` sends the latest Version
  as `base`, only on the user's request.

This replaces, in ADR-011's Decision, "and keeps no per-Site state": the CLI keeps none of its own,
and the marker is the one piece of per-Site state, held in the directory it describes. The rest of
that item (no watching, pushing or pulling of folders) stands.

## Alternatives

- Asking for `--base` on every edit: see Context.
- Keeping the Site and Version per directory in the CLI's configuration: a table keyed by paths
  that drifts when a directory is moved, copied or deleted, which is the state ADR-011 removed.

## Consequences

- The marker's name and fields are a format users and agents see in their directories; changing
  them must keep reading the old ones or say so.
- A directory copied for a second line of work carries the same marker, and the second edit of
  the two fails with 409, as it should.
- Sending hidden files would need an explicit option; until then a Site cannot contain a path with
  a segment that starts with a dot when it is sent from the CLI.
