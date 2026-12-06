-- The whole schema. It replaces the migrations that built up earlier databases; those databases
-- are not upgraded to it, and a new instance starts from here.

-- Sites. source_name is the Site's name: unique, and unchanged by a replace
CREATE TABLE sites (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  source_name TEXT NOT NULL UNIQUE,
  size INTEGER NOT NULL,
  published INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  folder_id TEXT,
  entry_path TEXT NOT NULL DEFAULT 'index.html'
);
CREATE INDEX idx_sites_created_at ON sites(created_at DESC);
CREATE INDEX idx_sites_title ON sites(title);
CREATE INDEX idx_sites_folder_id ON sites(folder_id);

-- Folders: the organizing shelf in the admin app
CREATE TABLE folders (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  position INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE UNIQUE INDEX idx_folders_name ON folders(name);

-- Version metadata. The file tree of each Version is in version_files
CREATE TABLE versions (
  site_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  title TEXT NOT NULL,
  size INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  entry_path TEXT NOT NULL DEFAULT 'index.html',
  PRIMARY KEY (site_id, version)
);

-- The file tree of each Version (Path -> content-addressed Object)
CREATE TABLE version_files (
  site_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  path TEXT NOT NULL,
  object_key TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size INTEGER NOT NULL,
  sha256 TEXT NOT NULL,
  PRIMARY KEY (site_id, version, path)
);
CREATE INDEX idx_version_files_object_key ON version_files(site_id, object_key);
