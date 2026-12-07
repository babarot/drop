// Sites: create from one HTML file, list, read, change, delete and download the Entry

import { and, count, desc, eq, isNull, like, max, or, sql } from 'drizzle-orm'
import { Hono } from 'hono'
import { SitePatch, SitesMove } from '../../../shared/api'
import { type DropEnv, readBlob } from '../../backend/types'
import {
  folders,
  pageText,
  pageTextJobs,
  type SiteRow,
  sites,
  versionFiles,
  versions,
} from '../../db/schema'
import { ENTRY_PATH } from '../../lib/delivery'
import { findFile } from '../../lib/files'
import { pageTextBehind } from '../../lib/page-text'
import { bodyMatches, contains, findMatches, searchTerms } from '../../lib/search'
import { createSite, deleteSiteObjects, SourceNameTakenError } from '../../lib/versions'
import { hasScope, need } from '../../middleware/scope'
import { currentMeta, parseHtmlUpload, putEntry, readBody, resolveFolder, toMeta } from './helpers'

export const siteRoutes = new Hono<DropEnv>()

// Create a new Site from a single HTML file. This is the one-file special case of the tree Commit
// (PUT /sites/:id/tree); the server computes the SHA-256 and puts the object at its content address
siteRoutes.post('/sites', need('write'), async (c) => {
  const upload = await parseHtmlUpload(c)
  if ('error' in upload) return c.json({ error: upload.error }, upload.status)

  const folderId = await resolveFolder(c.var.backend, upload.form.get('folderId'))
  if (folderId === undefined) return c.json({ error: 'folder not found' }, 400)

  // Check the name before writing the object, so a taken name leaves nothing behind
  const db = c.var.backend.db.orm
  const [taken] = await db
    .select({ id: sites.id })
    .from(sites)
    .where(eq(sites.sourceName, upload.sourceName))
  if (taken) return c.json({ error: 'source name already exists' }, 409)

  const id = crypto.randomUUID()
  const entry = await putEntry(c.var.backend, id, ENTRY_PATH, upload.file)
  try {
    const row = await createSite(
      c.var.backend,
      { id, sourceName: upload.sourceName, folderId },
      { entryPath: ENTRY_PATH, files: [entry], title: upload.title },
    )
    return c.json(toMeta(row, false, 1), 201)
  } catch (e) {
    if (!(e instanceof SourceNameTakenError)) throw e
    // Taken between the check and the commit. The id is new, so its object belongs to no Site
    c.var.backend.defer(deleteSiteObjects(c.var.backend, id))
    return c.json({ error: 'source name already exists' }, 409)
  }
})

siteRoutes.get('/sites', need('read'), async (c) => {
  const q = c.req.query('q')?.trim() ?? ''
  const folder = c.req.query('folder') ?? ''
  // sourceName may be repeated, to look up several Sites by name in one request (MCP's move_sites)
  const sourceNames = c.req.queries('sourceName')
  const limit = Math.min(Number(c.req.query('limit') ?? '50') || 50, 100)
  const offset = Number(c.req.query('offset') ?? '0') || 0
  const published = c.req.query('published')

  const db = c.var.backend.db.orm
  const conds = []
  if (sourceNames !== undefined) {
    // The dedicated path for matching a re-drop (exact match). Not combined with folder or search;
    // looks across all sites. The names go in as one JSON string, under D1's bound-parameter limit
    conds.push(
      sql`${sites.sourceName} IN (SELECT value FROM json_each(${JSON.stringify(sourceNames)}))`,
    )
  } else {
    if (q !== '') {
      // The title or Source name contains q, or one of the current version's pages contains every
      // word of it (ADR-026)
      conds.push(
        or(
          contains(sites.title, q),
          contains(sites.sourceName, q),
          sql`(${sites.id}, ${sites.version}) IN (select ${pageText.siteId}, ${pageText.version} from ${pageText} where ${bodyMatches(searchTerms(q))})`,
        ),
      )
    }
    if (folder === 'unfiled') conds.push(isNull(sites.folderId))
    else if (folder !== '') conds.push(eq(sites.folderId, folder))
    if (published === 'true') conds.push(eq(sites.published, 1))
    else if (published === 'false') conds.push(eq(sites.published, 0))
  }
  const where = conds.length > 0 ? and(...conds) : undefined

  const rows = await db
    .select()
    .from(sites)
    .where(where)
    .orderBy(desc(sites.createdAt))
    .limit(limit)
    .offset(offset)
  const [totalRow] = await db.select({ value: count() }).from(sites).where(where)

  const counts = await db
    .select({ siteId: versions.siteId, value: count(), latest: max(versions.version) })
    .from(versions)
    .groupBy(versions.siteId)
  const countMap = new Map(counts.map((r) => [r.siteId, r]))
  const matches = q === '' || sourceNames !== undefined ? new Map() : await findMatches(db, q, rows)

  return c.json({
    sites: rows.map((row) => {
      const v = countMap.get(row.id)
      const match = matches.get(row.id)
      return { ...toMeta(row, (v?.value ?? 0) > 1, v?.latest ?? 0), ...(match ? { match } : {}) }
    }),
    total: totalRow?.value ?? 0,
    indexing: await pageTextBehind(c.var.backend),
  })
})

siteRoutes.get('/sites/:id', need('read'), async (c) => {
  const db = c.var.backend.db.orm
  const [row] = await db
    .select()
    .from(sites)
    .where(eq(sites.id, c.req.param('id')))
  if (!row) return c.json({ error: 'not found' }, 404)
  return c.json(await currentMeta(c.var.backend, row))
})

// Download for getting the original back. It sits behind the admin API rather than on the public raw
// route so that private sites can be downloaded too.
// This surface returns HTML on the same origin, so it must never render (attachment + sandbox +
// nosniff). The client sets the file name (a.download)
siteRoutes.get('/sites/:id/download', need('read'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  const entry = await findFile(c.var.backend, id, row.entryPath)
  const obj = entry && (await readBlob(c.var.backend.blobs, entry.objectKey))
  if (!obj) return c.json({ error: 'not found' }, 404)

  c.header('Content-Disposition', 'attachment')
  c.header('Content-Security-Policy', 'sandbox')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Content-Type', 'text/html; charset=utf-8')
  c.header('Cache-Control', 'no-store')
  return c.body(obj.body)
})

// Manual title updates are not accepted (title always comes from the content. If manual renaming
// is ever needed, design it as a separate field that overrides the derived title)
siteRoutes.patch('/sites/:id', need('write'), async (c) => {
  const parsed = await readBody(c, SitePatch)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const body = parsed.data

  const db = c.var.backend.db.orm
  const patch: Partial<typeof sites.$inferInsert> = {}
  if (body.published !== undefined) {
    // Changing who can read the Site needs publish, on top of write
    if (!hasScope(c, 'publish')) return c.json({ error: 'this token lacks the publish scope' }, 403)
    patch.published = body.published ? 1 : 0
    // Only a change to published advances updatedAt. Moving to a folder is organizing, not a
    // content update, so it does not (a card's date changing would be confusing)
    patch.updatedAt = new Date().toISOString()
  }
  if (body.folderId !== undefined) {
    if (typeof body.folderId === 'string') {
      const [folder] = await db.select().from(folders).where(eq(folders.id, body.folderId))
      if (!folder) return c.json({ error: 'folder not found' }, 400)
    }
    patch.folderId = body.folderId
  }
  if (Object.keys(patch).length === 0) {
    return c.json({ error: 'nothing to update' }, 400)
  }
  const [row] = await db
    .update(sites)
    .set(patch)
    .where(eq(sites.id, c.req.param('id')))
    .returning()
  if (!row) return c.json({ error: 'not found' }, 404)
  return c.json(await currentMeta(c.var.backend, row))
})

// Put several Sites in a Folder, or take them out (folderId null), in one update: a client moving
// many Sites one PATCH at a time would run past the database queries a request may make. Like
// PATCH, moving is organizing and does not advance updatedAt
siteRoutes.post('/sites/move', need('write'), async (c) => {
  const parsed = await readBody(c, SitesMove)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const { ids, folderId } = parsed.data
  const db = c.var.backend.db.orm
  if (folderId !== null) {
    const [folder] = await db.select().from(folders).where(eq(folders.id, folderId))
    if (!folder) return c.json({ error: 'folder not found' }, 400)
  }
  const unique = [...new Set(ids)]
  // The ids go in as one JSON string expanded with json_each: one parameter per id would pass D1's
  // limit of bound parameters per statement (as insertFiles in src/lib/versions.ts does)
  const rows = await db
    .update(sites)
    .set({ folderId })
    .where(sql`${sites.id} IN (SELECT value FROM json_each(${JSON.stringify(unique)}))`)
    .returning({ id: sites.id })
  const moved = new Set(rows.map((r) => r.id))
  return c.json({ moved: [...moved], missing: unique.filter((id) => !moved.has(id)) })
})

siteRoutes.delete('/sites/:id', need('delete'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  // Delete from D1 first (if that fails, R2 is left alone). R2 is best effort
  const results = await c.var.backend.db.atomic([
    db.delete(sites).where(eq(sites.id, id)).returning(),
    db.delete(versions).where(eq(versions.siteId, id)),
    db.delete(versionFiles).where(eq(versionFiles.siteId, id)),
    // The page text index has no foreign keys (page_text is a virtual table)
    db.delete(pageText).where(eq(pageText.siteId, id)),
    db.delete(pageTextJobs).where(eq(pageTextJobs.siteId, id)),
  ])
  const [row] = results[0] as SiteRow[]
  if (!row) return c.json({ error: 'not found' }, 404)
  c.var.backend.defer(deleteSiteObjects(c.var.backend, id))
  return c.body(null, 204)
})
