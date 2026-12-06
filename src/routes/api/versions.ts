// Versions: the list, a Version's files, and restore

import { and, count, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { VersionMeta } from '../../../shared/api'
import { RestoreRequest } from '../../../shared/api'
import { type DropEnv, readBlob } from '../../backend/types'
import { sites, type VersionRow, versionFiles, versions } from '../../db/schema'
import { decodeFilePath } from '../../lib/delivery'
import { findFile, listFiles } from '../../lib/files'
import { writeArchive } from '../../lib/tar'
import { commitVersion, RestoreSourceGoneError } from '../../lib/versions'
import { need } from '../../middleware/scope'
import { parseVersion, readBody, toFileMetas, toMeta, toNewFile } from './helpers'

export const versionRoutes = new Hono<DropEnv>()

// The list of versions (entry point of the history UI)
versionRoutes.get('/sites/:id/versions', need('read'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  const rows = await db
    .select()
    .from(versions)
    .where(eq(versions.siteId, id))
    .orderBy(desc(versions.version))
  const latest = rows[0]?.version ?? 0
  const counts = await db
    .select({ version: versionFiles.version, value: count() })
    .from(versionFiles)
    .where(eq(versionFiles.siteId, id))
    .groupBy(versionFiles.version)
  const countOf = new Map(counts.map((r) => [r.version, r.value]))
  const list: VersionMeta[] = rows.map((v) => ({
    version: v.version,
    title: v.title,
    size: v.size,
    createdAt: v.createdAt,
    current: v.version === latest,
    entryPath: v.entryPath,
    fileCount: countOf.get(v.version) ?? 0,
  }))
  return c.json({ versions: list })
})

// A version's file list and Entry (for the per-file diff in history and the entry point of the 4c
// file tree)
versionRoutes.get('/sites/:id/versions/:version/files', need('read'), async (c) => {
  const id = c.req.param('id')
  const vn = parseVersion(c.req.param('version'))
  if (vn === null) return c.json({ error: 'invalid version' }, 400)
  const db = c.var.backend.db.orm
  const [v] = await db
    .select()
    .from(versions)
    .where(and(eq(versions.siteId, id), eq(versions.version, vn)))
  if (!v) return c.json({ error: 'not found' }, 404)

  return c.json({
    entry: v.entryPath,
    files: toFileMetas(await listFiles(c.var.backend, id, vn)),
  })
})

// The original of one file in a version (for diff and download). It may be binary, so the
// Content-Type is always octet-stream and it never renders (attachment + sandbox + nosniff). The
// client decides from the kind of Path whether to read it as text. A Path may contain # or ?, so
// decode it segment by segment from the URL path rather than c.req.param (same rule as
// decodeFilePath in delivery)
versionRoutes.get('/sites/:id/versions/:version/files/*', need('read'), async (c) => {
  const id = c.req.param('id')
  const vn = parseVersion(c.req.param('version'))
  if (vn === null) return c.json({ error: 'invalid version' }, 400)
  // ['', 'api', 'sites', id, 'versions', version, 'files', ...path]
  const path = decodeFilePath(new URL(c.req.url).pathname.split('/').slice(7).join('/'))
  if (path === null) return c.json({ error: 'not found' }, 404)
  const file = await findFile(c.var.backend, id, path, vn)
  const obj = file && (await readBlob(c.var.backend.blobs, file.objectKey))
  if (!obj) return c.json({ error: 'not found' }, 404)

  c.header('Content-Type', 'application/octet-stream')
  c.header('Content-Disposition', 'attachment')
  c.header('Content-Security-Policy', 'sandbox')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Cache-Control', 'no-store')
  return c.body(obj.body)
})

// All the files of a version as a gzipped tar (src/lib/tar.ts), for the MCP server's one-time
// download URLs. One query lists the files and each is read from the Object store, so the number of
// database queries does not grow with the files (Workers Free allows few per request). Like the
// single-file route above it never renders
versionRoutes.get('/sites/:id/versions/:version/archive', need('read'), async (c) => {
  const id = c.req.param('id')
  const vn = parseVersion(c.req.param('version'))
  if (vn === null) return c.json({ error: 'invalid version' }, 400)
  const files = await listFiles(c.var.backend, id, vn)
  if (files.length === 0) return c.json({ error: 'not found' }, 404)
  const keys = new Map(files.map((f) => [f.path, f.objectKey]))
  const body = writeArchive([...keys.keys()], async (path) => {
    const obj = await readBlob(c.var.backend.blobs, keys.get(path) as string)
    if (!obj) throw new Error(`${path} is missing from the object store`)
    return new Uint8Array(await obj.arrayBuffer())
  })
  c.header('Content-Type', 'application/gzip')
  c.header('Content-Disposition', 'attachment')
  c.header('Content-Security-Policy', 'sandbox')
  c.header('X-Content-Type-Options', 'nosniff')
  c.header('Cache-Control', 'no-store')
  return c.body(body)
})

// Copy the content of the given version (by default the one before the latest) and add it as a
// new version (like git revert). History only moves forward, so a restore can itself be undone
// by another restore
versionRoutes.post('/sites/:id/restore', need('write'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  // Without a body, "the one before the latest" (the toast's undo)
  const body = await readBody(c, RestoreRequest, { optional: true })
  if ('error' in body) return c.json({ error: body.error }, 400)
  const requested = body.data.version

  const [latest, previous] = await db
    .select()
    .from(versions)
    .where(eq(versions.siteId, id))
    .orderBy(desc(versions.version))
    .limit(2)
  if (!latest) return c.json({ error: 'nothing to restore' }, 409)

  let target: VersionRow | undefined
  if (requested === undefined) {
    target = previous
  } else if (requested === latest.version) {
    return c.json({ error: 'already current' }, 409)
  } else {
    ;[target] = await db
      .select()
      .from(versions)
      .where(and(eq(versions.siteId, id), eq(versions.version, requested)))
  }
  if (!target) return c.json({ error: 'nothing to restore' }, 409)

  // Nothing is copied in R2; the past version's file tree is pointed to again as is. The Entry is
  // also the source version's
  const files = (await listFiles(c.var.backend, id, target.version)).map(toNewFile)
  const entry = files.find((f) => f.path === target.entryPath)
  if (!entry || !(await c.var.backend.blobs.head(entry.objectKey))) {
    return c.json({ error: 'version content missing' }, 409)
  }

  // Bring back the title together with the body (invariant: title always comes from the content.
  // A version's title was derived from its body, so it can be used as is)
  let committed: Awaited<ReturnType<typeof commitVersion>>
  try {
    committed = await commitVersion(c.var.backend, row, {
      entryPath: target.entryPath,
      files,
      title: target.title,
      source: { version: target.version, entryPath: target.entryPath },
    })
  } catch (e) {
    if (e instanceof RestoreSourceGoneError) return c.json({ error: 'nothing to restore' }, 409)
    throw e
  }
  if (!committed) return c.json({ error: 'not found' }, 404)
  return c.json(toMeta(committed.site, true, committed.version))
})
