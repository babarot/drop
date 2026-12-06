// URLs that carry a View token: the preview, the history preview and the share link (ADR-002)

import { eq } from 'drizzle-orm'
import { Hono } from 'hono'
import type { DropEnv } from '../../backend/types'
import { sites } from '../../db/schema'
import { encodePath } from '../../lib/delivery'
import { createViewToken, createViewTokenUntil, SHARE_TTL_SECONDS } from '../../lib/view-token'
import { apiSessionExpiry } from '../../middleware/admin'
import { need, sessionOnly } from '../../middleware/scope'
import { filesBaseFor } from './helpers'

export const linkRoutes = new Hono<DropEnv>()

// Issue the URL of the Entry that the preview sheet (admin UI) puts in its iframe.
// Private sites are authorized with the same short-lived token as the shell (/p/:id),
// leaving the delivery side's authorization logic and CSP headers untouched
linkRoutes.get('/sites/:id/preview-url', sessionOnly, async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  // base is the root of the file tree. The file tree dialog uses it to open a Page in a new tab
  // (a Page cannot be opened with the admin cookie; see serveFile in src/routes/view.ts)
  const base = await filesBaseFor(c, row)
  return c.json({ url: `${base}${encodePath(row.entryPath)}`, base })
})

// The root of the history preview's file tree (/p/:id/h/{token}/, with a trailing /). Used with a
// version and Path appended. The token has the history scope and covers every version of the
// Site. Its expiry matches the admin's session (as in filesBaseFor). Even for a published
// Site, past versions open only with this token (/:id/h in src/routes/view.ts)
linkRoutes.get('/sites/:id/history-base', sessionOnly, async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  const token = await createViewTokenUntil(
    c.var.backend.previewSecret,
    id,
    await apiSessionExpiry(c),
    'history',
  )
  c.header('Cache-Control', 'no-store')
  return c.json({ base: `/p/${id}/h/${token}/` })
})

// Issue a short-lived share link that shows a private site for 10 minutes without publishing it.
// preview-url returns a relative URL for an iframe src, whereas this value is copied to the
// clipboard and handed to someone else, so it returns an absolute URL.
// It only stops working by expiring; there is no way to revoke an issued link individually
linkRoutes.get('/sites/:id/share-link', need('publish'), async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)
  // A time-limited link for a published site makes no sense (just use the public URL).
  // The menu does not offer it either, so reaching here means the caller made a mistake
  if (row.published === 1) return c.json({ error: 'already published' }, 400)

  const token = await createViewToken(c.var.backend.previewSecret, id, SHARE_TTL_SECONDS)
  const url = `${new URL(c.req.url).origin}/p/${id}?token=${token}`
  c.header('Cache-Control', 'no-store')
  return c.json({ url, expiresIn: SHARE_TTL_SECONDS })
})
