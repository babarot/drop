# ADR-013: Every File is content-addressed, and a database starts from one schema

## Status

Accepted

## Context

ADR-004 moved R2 to content-addressed keys (`sites/{siteId}/objects/{sha256}`) but left the objects
written before it where they were: `version_files.object_key` could point at `versions/{id}/…` or
`assets/{id}/…`, and those rows had no `sha256`. Every part that compares or copies Files carried a
second case for them: the tree comparison in the admin app could not tell whether two such Files
held the same content, `PATCH /api/sites/:id/tree` had to carry their keys over because a client
could not name them again, and deleting a Site listed three prefixes.

The database schema was the sum of the migrations that had built the first instance, including the
steps that existed only to keep a running Worker working while columns were removed.

drop is being moved to a new instance whose data is copied through the admin API, which writes
every Object at its content address. Nothing has to read the old keys after that.

## Decision

- Every File row has a `sha256`, and its `object_key` is the content address in its Site's prefix.
  There are no other keys. This replaces, in ADR-004's "R2 is content-addressed per Site", the
  sentence "Existing objects (`versions/{id}/…`, `assets/{id}/…`) are not moved.
  `version_files.object_key` keeps pointing at them".
- Two Files hold the same content exactly when their `sha256` match, and deleting a Site deletes its
  one prefix.
- The schema starts again from a single migration
  ([migrations/0001_init.sql](../../migrations/0001_init.sql)). A database built by the earlier
  migrations is not upgraded to it; its data moves to a new instance through the admin API.

## Alternatives

- Rewriting the old objects in place with a script, keeping the instance: the same result for the
  code, but it means a one-off job against production storage, while the data copy to a new
  instance has to be written anyway.
- Keeping the old migrations and adding one that makes `sha256` NOT NULL: it would fail on any
  database that still has old rows, so it could only run after such a script, and the history it
  keeps describes columns that no longer exist.

## Consequences

- A migration added later builds on `0001_init.sql`. The earlier instance's database can no longer
  be migrated by this repository, and nothing deploys to it.
- Code that reads Files may rely on `sha256` being present; a new way of writing Files must compute
  it.
