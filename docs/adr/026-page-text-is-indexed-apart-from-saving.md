# ADR-026: Page text is indexed apart from saving, and may lag behind it

## Status

Accepted

## Context

Sites could be searched only by title and Source name. People and AI clients remember a page by
what it says ("the report with the cost table"), and most pages are written in Japanese, which has
no spaces between words.

drop runs on Workers Free: 10 ms of CPU time and 50 D1 queries per request and per scheduled run,
and a daily allowance of rows read in D1. Saving already uses about that much CPU time, and turning
a large page into text (src/lib/html-text.ts) takes several milliseconds more. D1 and the Bun
backend's SQLite both have FTS5 with the trigram tokenizer; FTS5's default tokenizer reads a
Japanese sentence as one word.

## Decision

- The text of each Site's current HTML pages is kept in an FTS5 table with the trigram tokenizer
  ([migrations/0005_page_text.sql](../../migrations/0005_page_text.sql)), so that any part of a
  sentence of three characters or more can be found. Shorter words are looked for in the text
  directly.
- The index is derived data. R2 and the version tables are the truth; the index may lag behind or
  miss pages, and nothing that saves, reads or delivers a Site depends on it.
- The index is never built while saving. A save writes only the Site's current version number
  beside the version it already writes; a scheduled task builds the index a page at a time, every
  minute, on Workers and in `drop serve`. A failure in the index never fails a save, and body search
  may not find a page saved in the last minute or two.
- Search never matches the text of a version other than the Site's current one, so a lagging index
  can miss a Site but never shows it for what it no longer says. A search response tells how many
  Sites the index has not caught up with.
- Each unit of work is one page, and how much of a page is read and how many pages of a Site are
  indexed are bounded, so that every unit fits in one run. A page is claimed before it is tried,
  so that a run stopped for CPU time is retried later and a page that keeps failing is skipped
  instead of stopping the queue.
- Every write of the index carries its conditions in the statement itself (the claim still held,
  the Site still at that version), since a D1 batch is not an interactive transaction: a save, a
  delete or another run in between makes it write nothing.
- Search terms are passed to FTS5 as quoted strings, never as query syntax, and every other test
  of containment takes them literally.
- Results stay newest first, as before, and are not ranked by relevance.
- The tests that guard these rules are in [test/page-text.test.ts](../../test/page-text.test.ts).

## Alternatives

- Building the index in the save request, or after it with `waitUntil`: both spend the save
  request's CPU time, so a Site with many pages could fail to save, or fail to be indexed with no
  retry.
- FTS5's default tokenizer (unicode61): Japanese text could be found only by whole sentences.
- Ranking by relevance (bm25): the order of pages would change as the offset moves, and Sites
  found by title and by text would be ranked by different measures.
- An external search service: another account, another secret, and the text of private pages
  sent outside Cloudflare.

## Consequences

- A new way of saving a version must write the Site's current version number in the same batch,
  or the index lists the wrong version until the scheduled task repairs it.
- Deleting a Site must delete its index rows in the same batch: the FTS5 table has no foreign keys.
- `wrangler d1 export` cannot export a database with a virtual table. Time Travel still covers
  the database.
- The scheduled task uses one of the account's Cron Triggers, of which Workers Free allows few.
- The bounds on pages per Site and bytes per page mean a word deep in a large Site may not be
  found; they are constants, set by what one scheduled run can do.
