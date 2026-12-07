-- Searching Sites by the text of their pages (ADR-026). The index is derived from the current
-- version's HTML pages and built a page at a time by a scheduled task, never while saving.

-- The current version, a copy of max(versions.version) written in the same batch as the version
-- (like entry_path), so that the scheduled task and search need not scan versions
ALTER TABLE sites ADD COLUMN version INTEGER NOT NULL DEFAULT 1;
UPDATE sites SET version = coalesce(
  (SELECT max(version) FROM versions WHERE versions.site_id = sites.id), 1);

-- The version whose pages are listed in page_text_jobs. NULL until the scheduled task lists them
ALTER TABLE sites ADD COLUMN text_queued INTEGER;
CREATE INDEX sites_text_unqueued ON sites (id) WHERE text_queued IS NOT version;

-- The text of each indexed page. Only rows whose version is the Site's current version are
-- searched. trigram finds a word inside a Japanese sentence, which has no spaces between words
CREATE VIRTUAL TABLE page_text USING fts5(
  site_id UNINDEXED,
  version UNINDEXED,
  path UNINDEXED,
  body,
  tokenize = 'trigram'
);

-- The pages to index and where each stands: pending, done, or skipped after failing too often.
-- claim is written by the attempt in progress; a result is written only while it still matches
CREATE TABLE page_text_jobs (
  site_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  object_key TEXT NOT NULL,
  size INTEGER NOT NULL,
  -- Entry first, then by Path
  position INTEGER NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_at TEXT NOT NULL,
  claim TEXT,
  state TEXT NOT NULL DEFAULT 'pending',
  PRIMARY KEY (site_id, version, path)
);
CREATE INDEX page_text_jobs_due ON page_text_jobs (next_at) WHERE state = 'pending';
CREATE INDEX page_text_jobs_pending_site ON page_text_jobs (site_id) WHERE state = 'pending';
