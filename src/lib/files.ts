import { and, asc, eq, inArray, type SQL, sql } from 'drizzle-orm'
import type { Backend } from '../backend/types'
import { type VersionFileRow, versionFiles } from '../db/schema'

// The current version = the Site's highest version. versions and version_files are written in
// the same batch, so the rows for the highest version in versions are always complete
export const currentVersionOf = (siteId: string): SQL =>
  sql`(select max(version) from versions where site_id = ${siteId})`

// Without version, it reads from the current version
export async function findFile(
  backend: Backend,
  siteId: string,
  path: string,
  version?: number,
): Promise<VersionFileRow | null> {
  const [row] = await backend.db.orm
    .select()
    .from(versionFiles)
    .where(
      and(
        eq(versionFiles.siteId, siteId),
        eq(versionFiles.version, version ?? currentVersionOf(siteId)),
        eq(versionFiles.path, path),
      ),
    )
  return row ?? null
}

export async function listFiles(
  backend: Backend,
  siteId: string,
  version?: number,
): Promise<VersionFileRow[]> {
  return backend.db.orm
    .select()
    .from(versionFiles)
    .where(
      and(
        eq(versionFiles.siteId, siteId),
        eq(versionFiles.version, version ?? currentVersionOf(siteId)),
      ),
    )
    .orderBy(asc(versionFiles.path))
}

// A file name that can go into a download name as a quoted-string as is
export const ASCII_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/

// D1 allows up to 100 bound parameters per query (leave room for siteId)
const REF_CHUNK = 90

// Delete from R2 the keys that no row of the Site references.
// Always call this pruning after the commit's batch (deciding before the batch would miss a new
// version that points at the same object as the pruned one).
export async function deleteUnreferenced(
  backend: Backend,
  siteId: string,
  keys: string[],
): Promise<void> {
  const db = backend.db.orm
  const unique = [...new Set(keys)]
  const orphans: string[] = []
  for (let i = 0; i < unique.length; i += REF_CHUNK) {
    const chunk = unique.slice(i, i + REF_CHUNK)
    const files = await db
      .selectDistinct({ key: versionFiles.objectKey })
      .from(versionFiles)
      .where(and(eq(versionFiles.siteId, siteId), inArray(versionFiles.objectKey, chunk)))
    const referenced = new Set(files.map((r) => r.key))
    orphans.push(...chunk.filter((k) => !referenced.has(k)))
  }
  await backend.blobs.delete(orphans)
}
