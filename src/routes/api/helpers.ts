// Shapes and parsing shared by the admin API's route modules

import { count, eq, max } from 'drizzle-orm'
import type { z } from 'zod'
import type { FolderMeta, SiteMeta, VersionFileMeta } from '../../../shared/api'
import { issueMessage, isUrlLike, SOURCE_NAME_URL_ERROR } from '../../../shared/api'
import { MAX_PAGE_SIZE } from '../../../shared/files'
import type { Backend, DropContext } from '../../backend/types'
import { type FolderRow, folders, type SiteRow, versions } from '../../db/schema'
import { objectKeyOf, putObject, sha256Hex } from '../../lib/tree'
import { extractHtmlTitle, type NewFile } from '../../lib/versions'
import { createViewTokenUntil } from '../../lib/view-token'
import { apiSessionExpiry } from '../../middleware/admin'

export function toMeta(row: SiteRow, hasHistory: boolean, version: number): SiteMeta {
  return {
    id: row.id,
    title: row.title,
    sourceName: row.sourceName,
    size: row.size,
    published: row.published === 1,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    hasHistory,
    folderId: row.folderId,
    version,
  }
}

// The meta of a Site as it is now: its current Version, and whether there is one before it
export async function currentMeta(backend: Backend, row: SiteRow): Promise<SiteMeta> {
  const [v] = await backend.db.orm
    .select({ value: count(), latest: max(versions.version) })
    .from(versions)
    .where(eq(versions.siteId, row.id))
  return toMeta(row, (v?.value ?? 0) > 1, v?.latest ?? 0)
}

// The number of the current (highest) Version. undefined if there are no rows
export async function latestVersion(backend: Backend, id: string): Promise<number | undefined> {
  const [latest] = await backend.db.orm
    .select({ version: max(versions.version) })
    .from(versions)
    .where(eq(versions.siteId, id))
  return latest?.version ?? undefined
}

export function toFolderMeta(row: FolderRow, siteCount: number): FolderMeta {
  return { id: row.id, name: row.name, position: row.position, siteCount }
}

// A drop made while a folder is shown goes straight into that folder (optional field).
// null if not given, undefined if the folder does not exist
export async function resolveFolder(
  backend: Backend,
  raw: unknown,
): Promise<string | null | undefined> {
  if (raw === undefined || raw === null || raw === '') return null
  if (typeof raw !== 'string') return undefined
  const db = backend.db.orm
  const [folder] = await db.select().from(folders).where(eq(folders.id, raw))
  return folder ? folder.id : undefined
}

// Shape a version_files row so it can be copied as is into a new version
export const toNewFile = (f: NewFile): NewFile => ({
  path: f.path,
  objectKey: f.objectKey,
  contentType: f.contentType,
  size: f.size,
  sha256: f.sha256,
})

// Build the Entry row from the body. The object goes to its content address (an existing one is
// not overwritten)
export async function putEntry(
  backend: Backend,
  siteId: string,
  path: string,
  file: File,
): Promise<NewFile> {
  const body = await file.arrayBuffer()
  const sha256 = await sha256Hex(body)
  await putObject(backend, siteId, sha256, body)
  return {
    path,
    objectKey: objectKeyOf(siteId, sha256),
    contentType: 'text/html',
    size: body.byteLength,
    sha256,
  }
}

// Turn a version's rows into the API shape
export function toFileMetas(rows: NewFile[]): VersionFileMeta[] {
  return rows.map((f) => ({
    path: f.path,
    objectKey: f.objectKey,
    sha256: f.sha256,
    size: f.size,
    contentType: f.contentType,
  }))
}

// title is always derived from the current content (<title> tag ?? sourceName).
// Keeping this invariant in every operation that rewrites the body (upload / replace / restore)
// prevents a restore from bringing back only the body and leaving the title behind
export type HtmlUpload =
  | { file: File; sourceName: string; title: string; form: FormData }
  | { error: string; status: 400 | 413 }

export async function parseHtmlUpload(c: DropContext): Promise<HtmlUpload> {
  const contentLength = Number(c.req.header('Content-Length') ?? '0')
  // Reject early from the header alone, allowing for multipart overhead
  if (contentLength > MAX_PAGE_SIZE + 64 * 1024) {
    return { error: `file too large (max ${MAX_PAGE_SIZE / 1024 / 1024}MB)`, status: 413 }
  }

  const form = await c.req.formData().catch(() => null)
  if (!form) return { error: 'file field is required', status: 400 }
  const file = form.get('file')
  if (!(file instanceof File)) {
    return { error: 'file field is required', status: 400 }
  }
  if (file.size > MAX_PAGE_SIZE) {
    return { error: `file too large (max ${MAX_PAGE_SIZE / 1024 / 1024}MB)`, status: 413 }
  }
  const isHtml = file.type.startsWith('text/html') || /\.html?$/i.test(file.name)
  if (!isHtml) {
    return { error: 'only HTML files are accepted', status: 400 }
  }

  // The Source name is the file name without its extension, unless one is given
  const given = form.get('sourceName')
  const sourceName =
    typeof given === 'string' && given.trim() !== ''
      ? given.trim()
      : file.name.replace(/\.html?$/i, '') || 'untitled'
  if (isUrlLike(sourceName)) return { error: SOURCE_NAME_URL_ERROR, status: 400 }
  const title = (await extractHtmlTitle(file)) ?? sourceName

  return { file, sourceName, title, form }
}

// The root URL of the file tree (with a trailing /). For a private site, a token for the admin
// UI goes in the path. Its expiry matches the admin's session (as in the shell;
// src/routes/view.ts). The token is in the path for the same reason as filesBase in
// src/routes/view.ts (ADR-004)
export async function filesBaseFor(c: DropContext, row: SiteRow): Promise<string> {
  if (row.published === 1) return `/p/${row.id}/f/`
  const token = await createViewTokenUntil(
    c.var.backend.previewSecret,
    row.id,
    await apiSessionExpiry(c),
  )
  return `/p/${row.id}/t/${token}/`
}

// The shape of a version number (an integer of 1 or more). Anything else is a 400
export const parseVersion = (raw: string): number | null =>
  /^[1-9]\d{0,8}$/.test(raw) ? Number(raw) : null

// Read a JSON body with a schema (shared/api.ts). A body that is not JSON is read as missing:
// "invalid body", or the empty object when the route takes an optional body
export async function readBody<T extends z.ZodType>(
  c: DropContext,
  schema: T,
  opts: { optional?: boolean } = {},
): Promise<{ data: z.output<T> } | { error: string }> {
  const raw = await c.req.json<unknown>().catch(() => undefined)
  if (raw === undefined || raw === null) {
    if (!opts.optional) return { error: 'invalid body' }
  }
  const parsed = schema.safeParse(raw ?? {})
  return parsed.success ? { data: parsed.data } : { error: issueMessage(parsed.error) }
}
