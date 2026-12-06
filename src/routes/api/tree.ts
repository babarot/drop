// The content of a Site: Objects, committing a tree, changing it, and replacing the Entry

import { and, desc, eq } from 'drizzle-orm'
import { Hono } from 'hono'
import { MAX_FILE_SIZE } from '../../../shared/files'
import { type DropEnv, readBlob } from '../../backend/types'
import { type SiteRow, sites, versions } from '../../db/schema'
import { listFiles } from '../../lib/files'
import {
  ChecksumMismatchError,
  listObjects,
  objectKeyOf,
  parseTree,
  putObject,
  SHA256_RE,
  SITE_ID_RE,
} from '../../lib/tree'
import { applyPatch, parsePatch } from '../../lib/tree-patch'
import {
  commitVersion,
  createSite,
  extractHtmlTitle,
  type NewFile,
  SiteExistsError,
  SourceNameTakenError,
  StaleBaseError,
  siteHasHistory,
} from '../../lib/versions'
import {
  latestVersion,
  parseHtmlUpload,
  putEntry,
  resolveFolder,
  toFileMetas,
  toMeta,
  toNewFile,
} from './helpers'

export const treeRoutes = new Hono<DropEnv>()

// The query before sending: returns the hashes of objects the Site does not have. Accepted even
// without a Site row (a new Site puts its objects before the Commit). Looks them up in one list
// instead of a HEAD per object
treeRoutes.post('/sites/:id/objects/missing', async (c) => {
  const id = c.req.param('id')
  if (!SITE_ID_RE.test(id)) return c.json({ error: 'invalid site id' }, 400)
  const body = await c.req.json<{ sha256?: unknown }>().catch(() => null)
  const hashes = body?.sha256
  if (!Array.isArray(hashes) || !hashes.every((h) => typeof h === 'string' && SHA256_RE.test(h))) {
    return c.json({ error: 'sha256 must be an array of lowercase hex SHA-256' }, 400)
  }
  const have = await listObjects(c.var.backend, id)
  return c.json({ missing: [...new Set(hashes as string[])].filter((h) => !have.has(h)) })
})

// Sending an object. The content is the raw body, and R2 verifies the hash before writing
// (nothing is left if it does not match). An existing object is not overwritten. Accepted even
// without a Site row (for the same reason as missing)
treeRoutes.put('/sites/:id/objects/:sha256', async (c) => {
  const id = c.req.param('id')
  const sha256 = c.req.param('sha256')
  if (!SITE_ID_RE.test(id)) return c.json({ error: 'invalid site id' }, 400)
  if (!SHA256_RE.test(sha256)) return c.json({ error: 'invalid sha256' }, 400)
  // Content-Length is required because a stream passed to R2 must have a known length.
  // Without it, 411 (treating it as 0 would let a chunked body on the Bun server slip past the
  // size check)
  const declared = c.req.header('Content-Length')
  if (declared === undefined || !/^\d+$/.test(declared)) {
    return c.json({ error: 'Content-Length required' }, 411)
  }
  const contentLength = Number(declared)
  if (contentLength > MAX_FILE_SIZE) {
    return c.json({ error: `file too large (max ${MAX_FILE_SIZE / 1024 / 1024}MB)` }, 413)
  }
  const body = c.req.raw.body ?? new Uint8Array(0)
  try {
    const result = await putObject(c.var.backend, id, sha256, body)
    return c.json({ sha256 }, result === 'created' ? 201 : 200)
  } catch (e) {
    if (e instanceof ChecksumMismatchError) return c.json({ error: e.message }, 400)
    throw e
  }
})

// Commit: finalize the whole tree as one version. With create, a new Site is made.
// For an existing Site, the tree sent becomes the new version as is (files not sent are gone from
// the new version and remain in the old ones. ADR-004).
// base (optional) is the version the sender started from. As with PATCH /tree, if it is not the
// latest, 409 and nothing is committed (so a CLI push cannot overwrite changes on drop's side
// with stale content)
treeRoutes.put('/sites/:id/tree', async (c) => {
  const id = c.req.param('id')
  if (!SITE_ID_RE.test(id)) return c.json({ error: 'invalid site id' }, 400)
  const body = await c.req
    .json<{ entry?: unknown; files?: unknown; create?: unknown; base?: unknown }>()
    .catch(() => null)
  if (!body) return c.json({ error: 'invalid body' }, 400)
  const base = body.base
  if (base !== undefined) {
    if (typeof base !== 'number' || !Number.isSafeInteger(base) || base < 1) {
      return c.json({ error: 'invalid base' }, 400)
    }
    if (body.create !== undefined) return c.json({ error: 'base is not allowed with create' }, 400)
  }

  const tree = parseTree(body.entry, body.files)
  if ('error' in tree) return c.json({ error: tree.error }, 400)

  let create: { sourceName: string; folderId: string | null } | null = null
  let row: SiteRow | undefined
  if (body.create !== undefined) {
    const raw = body.create as { sourceName?: unknown; folderId?: unknown } | null
    const sourceName = typeof raw?.sourceName === 'string' ? raw.sourceName.trim() : ''
    if (sourceName === '') return c.json({ error: 'create.sourceName is required' }, 400)
    const folderId = await resolveFolder(c.var.backend, raw?.folderId)
    if (folderId === undefined) return c.json({ error: 'folder not found' }, 400)
    create = { sourceName, folderId }
  } else {
    const db = c.var.backend.db.orm
    ;[row] = await db.select().from(sites).where(eq(sites.id, id))
    if (!row) return c.json({ error: 'not found' }, 404)
    if (base !== undefined && (await latestVersion(c.var.backend, id)) !== base) {
      return c.json({ error: 'the site was updated elsewhere' }, 409)
    }
  }

  // Every object must exist and match its declared size
  const have = await listObjects(c.var.backend, id)
  const bad = tree.files.find((f) => have.get(f.sha256) !== f.size)
  if (bad) return c.json({ error: `missing or mismatched object: ${bad.path}` }, 400)

  const files: NewFile[] = tree.files.map((f) => ({
    path: f.path,
    objectKey: objectKeyOf(id, f.sha256),
    contentType: f.contentType,
    size: f.size,
    sha256: f.sha256,
  }))
  const entryFile = files.find((f) => f.path === tree.entry) as NewFile
  const entryObj = await readBlob(c.var.backend.blobs, entryFile.objectKey)
  if (!entryObj) return c.json({ error: `missing object: ${tree.entry}` }, 400)
  const sourceName = create?.sourceName ?? row?.sourceName ?? ''
  const title = (await extractHtmlTitle(await entryObj.arrayBuffer())) ?? sourceName
  const next = { entryPath: tree.entry, files, title }

  if (create) {
    try {
      const created = await createSite(c.var.backend, { id, ...create }, next)
      return c.json(toMeta(created, false, 1), 201)
    } catch (e) {
      if (e instanceof SiteExistsError) return c.json({ error: 'site already exists' }, 409)
      if (e instanceof SourceNameTakenError) {
        return c.json({ error: 'source name already exists' }, 409)
      }
      throw e
    }
  }
  try {
    const committed = await commitVersion(c.var.backend, row as SiteRow, {
      ...next,
      ...(base === undefined ? {} : { base }),
    })
    if (!committed) return c.json({ error: 'not found' }, 404)
    return c.json(toMeta(committed.site, true, committed.version))
  } catch (e) {
    if (e instanceof StaleBaseError) {
      return c.json({ error: 'the site was updated elsewhere' }, 409)
    }
    throw e
  }
})

// The current version's tree (entry point of the file tree dialog). version is the base for
// PATCH /tree
treeRoutes.get('/sites/:id/files', async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [v] = await db
    .select()
    .from(versions)
    .where(eq(versions.siteId, id))
    .orderBy(desc(versions.version))
    .limit(1)
  if (!v) return c.json({ error: 'not found' }, 404)
  return c.json({
    version: v.version,
    entry: v.entryPath,
    files: toFileMetas(await listFiles(c.var.backend, id, v.version)),
  })
})

// Changes to the current tree (adding, replacing and deleting files, and changing the Entry).
// See src/lib/tree-patch.ts. The changes are applied to the base version's tree and committed
// after checking inside the batch that base is still the latest. If not, 409 (the dialog reloads
// the list)
treeRoutes.patch('/sites/:id/tree', async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  const patch = parsePatch(await c.req.json().catch(() => null))
  if ('error' in patch) return c.json({ error: patch.error }, 400)

  const [base] = await db
    .select()
    .from(versions)
    .where(and(eq(versions.siteId, id), eq(versions.version, patch.base)))
  if (!base || (await latestVersion(c.var.backend, id)) !== patch.base) {
    return c.json({ error: 'the site was updated elsewhere' }, 409)
  }

  const baseFiles = (await listFiles(c.var.backend, id, base.version)).map(toNewFile)
  const applied = applyPatch(id, baseFiles, base.entryPath, patch)
  if ('error' in applied) return c.json({ error: applied.error }, 400)

  // The objects being added must exist and match their declared size (as in PUT /tree)
  if (patch.put.length > 0) {
    const have = await listObjects(c.var.backend, id)
    const bad = patch.put.find((f) => have.get(f.sha256) !== f.size)
    if (bad) return c.json({ error: `missing or mismatched object: ${bad.path}` }, 400)
  }

  // title always comes from the Entry. Reread it only when the Entry or its content changed
  const entryFile = applied.files.find((f) => f.path === applied.entry) as NewFile
  const baseEntry = baseFiles.find((f) => f.path === base.entryPath)
  let title = base.title
  if (entryFile.objectKey !== baseEntry?.objectKey) {
    const obj = await readBlob(c.var.backend.blobs, entryFile.objectKey)
    if (!obj) return c.json({ error: `missing object: ${applied.entry}` }, 400)
    title = (await extractHtmlTitle(await obj.arrayBuffer())) ?? row.sourceName
  }

  try {
    const committed = await commitVersion(c.var.backend, row, {
      entryPath: applied.entry,
      files: applied.files,
      title,
      base: patch.base,
    })
    if (!committed) return c.json({ error: 'not found' }, 404)
    return c.json(toMeta(committed.site, true, committed.version))
  } catch (e) {
    if (e instanceof StaleBaseError) {
      return c.json({ error: 'the site was updated elsewhere' }, 409)
    }
    throw e
  }
})

// Replace: add a new version and move the latest pointer to it.
// id, sourceName and published are kept, and title is derived again from the new body
treeRoutes.put('/sites/:id/file', async (c) => {
  const id = c.req.param('id')
  const db = c.var.backend.db.orm
  const [row] = await db.select().from(sites).where(eq(sites.id, id))
  if (!row) return c.json({ error: 'not found' }, 404)

  const upload = await parseHtmlUpload(c)
  if ('error' in upload) return c.json({ error: upload.error }, upload.status)

  // sourceName identifies the site, so the name of the file used for the replace does not
  // overwrite it. title is derived again from the new body (falls back to sourceName without
  // <title>)
  const title = (await extractHtmlTitle(upload.file)) ?? row.sourceName
  // Replace only the Entry and carry the other files over from the current tree (phase 3,
  // decision 1)
  const entry = await putEntry(c.var.backend, id, row.entryPath, upload.file)
  const current = await listFiles(c.var.backend, id)
  const files = [...current.filter((f) => f.path !== row.entryPath).map(toNewFile), entry]
  const committed = await commitVersion(c.var.backend, row, {
    entryPath: row.entryPath,
    files,
    title,
  })
  if (!committed) return c.json({ error: 'not found' }, 404)
  return c.json(
    toMeta(committed.site, await siteHasHistory(c.var.backend, committed.site), committed.version),
  )
})
