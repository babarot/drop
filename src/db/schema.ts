import { index, integer, primaryKey, sqliteTable, text } from 'drizzle-orm/sqlite-core'

export const sites = sqliteTable('sites', {
  id: text('id').primaryKey(),
  // title: a label for humans. Always derived from the current content (<title> tag ?? sourceName)
  title: text('title').notNull(),
  // sourceName: the Site's name, unique across Sites. Taken from the dropped file's name (without
  // extension) unless given. Used to match re-drops, to name a Site to the MCP tools and as the download
  // name, and unchanged by a replace
  sourceName: text('source_name').notNull().unique(),
  size: integer('size').notNull(),
  published: integer('published').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
  // The folder it belongs to (NULL = unfiled). An organizing concept of the admin UI only, never
  // exposed on public sites
  folderId: text('folder_id'),
  // The Path of the Page shown first (ADR-004). A copy of the current version's
  // versions.entry_path, always updated together in the commit batch
  entryPath: text('entry_path').notNull().default('index.html'),
  // The current version: a copy of max(versions.version), written in the commit batch like
  // entryPath, so that the page text index and search need not scan versions
  version: integer('version').notNull().default(1),
  // The version whose pages are listed in page_text_jobs (src/lib/page-text.ts)
  textQueued: integer('text_queued'),
})

// Folders (a site belongs to at most one folder). position is the manual order on the bar
export const folders = sqliteTable('folders', {
  id: text('id').primaryKey(),
  name: text('name').notNull().unique(),
  position: integer('position').notNull().default(0),
  createdAt: text('created_at').notNull(),
  updatedAt: text('updated_at').notNull(),
})

// Version metadata. The content (file tree) lives in version_files.
// version increases monotonically within a site and is never reused, even after pruning
export const versions = sqliteTable(
  'versions',
  {
    siteId: text('site_id').notNull(),
    version: integer('version').notNull(),
    title: text('title').notNull(),
    // The total of all files (Paths pointing at the same object count once)
    size: integer('size').notNull(),
    createdAt: text('created_at').notNull(),
    // This version's Entry. sites.entry_path is a copy of this value for the current version
    entryPath: text('entry_path').notNull().default('index.html'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.version] })],
)

// The file tree of each version (Path → Object). Delivery reads only from here (ADR-004).
// One object_key can be pointed at by several versions and Paths, so before deleting an object
// in R2, confirm that no row references it anymore (the pruning in src/lib/versions.ts)
export const versionFiles = sqliteTable(
  'version_files',
  {
    siteId: text('site_id').notNull(),
    version: integer('version').notNull(),
    // NFC-normalized, /-separated, no leading / (e.g. about/index.html)
    path: text('path').notNull(),
    objectKey: text('object_key').notNull(),
    // The value the server determined from the Path's extension
    contentType: text('content_type').notNull(),
    size: integer('size').notNull(),
    // The content address of the Object (object_key is derived from it)
    sha256: text('sha256').notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.siteId, t.version, t.path] }),
    index('idx_version_files_object_key').on(t.siteId, t.objectKey),
  ],
)

export type SiteRow = typeof sites.$inferSelect
export type VersionRow = typeof versions.$inferSelect
export type VersionFileRow = typeof versionFiles.$inferSelect
export type FolderRow = typeof folders.$inferSelect

// One-time URLs of the MCP server (migrations/0004_mcp.sql). Only the SHA-256 of a token is stored
export const transferTickets = sqliteTable(
  'transfer_tickets',
  {
    idHash: text('id_hash').primaryKey(),
    kind: text('kind', { enum: ['create', 'upload', 'download'] }).notNull(),
    siteId: text('site_id'),
    version: integer('version'),
    sourceName: text('source_name'),
    folderId: text('folder_id'),
    createdAt: text('created_at').notNull(),
    expiresAt: text('expires_at').notNull(),
    usedAt: text('used_at'),
  },
  (t) => [index('transfer_tickets_expires_at').on(t.expiresAt)],
)

// MCP clients a signed-in person has authorized
export const mcpClients = sqliteTable('mcp_clients', {
  clientId: text('client_id').primaryKey(),
  authorizedAt: text('authorized_at').notNull(),
})

export type TransferTicketRow = typeof transferTickets.$inferSelect

// The text of the current version's HTML pages, for search (ADR-026). An FTS5 virtual table made
// by migrations/0005_page_text.sql; declared here only to query it
export const pageText = sqliteTable('page_text', {
  siteId: text('site_id').notNull(),
  version: integer('version').notNull(),
  path: text('path').notNull(),
  body: text('body').notNull(),
})

// The pages the scheduled task is to index, and where each stands (src/lib/page-text.ts)
export const pageTextJobs = sqliteTable(
  'page_text_jobs',
  {
    siteId: text('site_id').notNull(),
    version: integer('version').notNull(),
    path: text('path').notNull(),
    objectKey: text('object_key').notNull(),
    size: integer('size').notNull(),
    position: integer('position').notNull(),
    attempts: integer('attempts').notNull().default(0),
    nextAt: text('next_at').notNull(),
    claim: text('claim'),
    state: text('state', { enum: ['pending', 'done', 'skipped'] })
      .notNull()
      .default('pending'),
  },
  (t) => [primaryKey({ columns: [t.siteId, t.version, t.path] })],
)
