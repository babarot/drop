// Folders: the organizing shelf of the admin app

import { asc, count, eq, max } from 'drizzle-orm'
import { Hono } from 'hono'
import { FolderCreate, FolderPatch } from '../../../shared/api'
import type { DropEnv } from '../../backend/types'
import { type FolderRow, folders, sites } from '../../db/schema'
import { isUniqueViolation } from '../../lib/db-errors'
import { need } from '../../middleware/scope'
import { readBody, toFolderMeta } from './helpers'

export const folderRoutes = new Hono<DropEnv>()

// The list of folders (entry point of the folder bar). Ascending by position, with each folder's
// count and the unfiled count
folderRoutes.get('/folders', need('read'), async (c) => {
  const db = c.var.backend.db.orm
  const rows = await db
    .select()
    .from(folders)
    .orderBy(asc(folders.position), asc(folders.createdAt))
  const counts = await db
    .select({ folderId: sites.folderId, value: count() })
    .from(sites)
    .groupBy(sites.folderId)
  const countMap = new Map(counts.map((r) => [r.folderId, r.value]))
  return c.json({
    folders: rows.map((row) => toFolderMeta(row, countMap.get(row.id) ?? 0)),
    unfiledCount: countMap.get(null) ?? 0,
  })
})

folderRoutes.post('/folders', need('write'), async (c) => {
  const body = await readBody(c, FolderCreate, { optional: true })
  if ('error' in body) return c.json({ error: body.error }, 400)
  const { name } = body.data

  const db = c.var.backend.db.orm
  // Append at the end (max+1). Reordering is done with position in PATCH
  const [maxRow] = await db.select({ value: max(folders.position) }).from(folders)
  const now = new Date().toISOString()
  const row: FolderRow = {
    id: crypto.randomUUID(),
    name,
    position: (maxRow?.value ?? -1) + 1,
    createdAt: now,
    updatedAt: now,
  }
  try {
    await db.insert(folders).values(row)
  } catch (e) {
    if (isUniqueViolation(e)) return c.json({ error: 'folder name already exists' }, 409)
    throw e
  }
  return c.json(toFolderMeta(row, 0), 201)
})

folderRoutes.patch('/folders/:id', need('write'), async (c) => {
  const parsed = await readBody(c, FolderPatch)
  if ('error' in parsed) return c.json({ error: parsed.error }, 400)
  const body = parsed.data

  const patch: Partial<typeof folders.$inferInsert> = {}
  if (body.name !== undefined) patch.name = body.name
  if (body.position !== undefined) patch.position = body.position
  if (Object.keys(patch).length === 0) {
    return c.json({ error: 'nothing to update' }, 400)
  }
  patch.updatedAt = new Date().toISOString()

  const db = c.var.backend.db.orm
  let row: FolderRow | undefined
  try {
    ;[row] = await db
      .update(folders)
      .set(patch)
      .where(eq(folders.id, c.req.param('id')))
      .returning()
  } catch (e) {
    if (isUniqueViolation(e)) return c.json({ error: 'folder name already exists' }, 409)
    throw e
  }
  if (!row) return c.json({ error: 'not found' }, 404)

  const [countRow] = await db
    .select({ value: count() })
    .from(sites)
    .where(eq(sites.folderId, row.id))
  return c.json(toFolderMeta(row, countRow?.value ?? 0))
})

// Delete a folder. Its sites go back to unfiled (the sites are not deleted). Atomic in one batch
folderRoutes.delete('/folders/:id', need('delete'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const results = await c.var.backend.db.atomic([
    db.delete(folders).where(eq(folders.id, id)).returning(),
    db.update(sites).set({ folderId: null }).where(eq(sites.folderId, id)),
  ])
  const [row] = results[0] as FolderRow[]
  if (!row) return c.json({ error: 'not found' }, 404)
  return c.body(null, 204)
})
