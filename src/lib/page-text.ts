// The page text index (ADR-026): the text of each Site's current HTML pages in an FTS5 table, for
// searching Sites by what their pages say. It is derived data, built here by a scheduled task a
// page at a time and never while saving, so a failure here never fails a save and every unit of
// work fits in one run's CPU time.
//
// A run has two steps:
// 1. List: for each Site whose current version is not yet listed (sites.text_queued), put its
//    HTML pages in page_text_jobs
// 2. Index: take due jobs one by one. An attempt first claims its job (attempts, next_at and a
//    fresh claim, written before trying, so a run stopped for CPU time is retried later and a page
//    that keeps failing is skipped), reads the page from R2, turns it into text, and writes the
//    result only while the job still holds its claim and the Site is still at that version
//
// D1 runs a batch without an interactive transaction, so every condition that guards a write is
// part of the statement itself, never a value read beforehand.

import { and, asc, eq, lte, sql } from 'drizzle-orm'
import type { Backend } from '../backend/types'
import { pageText, pageTextJobs, sites, versionFiles, versions } from '../db/schema'
import { htmlToText, TEXT_INPUT_MAX_BYTES } from './html-text'

// The most pages of one Site that go into the index (the Entry first, then by Path)
export const PAGE_TEXT_MAX_PAGES = 20
// Attempts at one page before it is skipped
export const PAGE_TEXT_MAX_ATTEMPTS = 3
// How much one run does. Workers Free allows 10 ms of CPU time and 50 D1 queries per run: listing
// a Site takes up to 4 queries and indexing a page up to 5, and one page of the most HTML read at
// once takes about 4 ms to turn into text
const LIST_PER_RUN = 3
const PAGES_PER_RUN = 6
const BYTES_PER_RUN = TEXT_INPUT_MAX_BYTES + 32 * 1024
// How long a claimed job waits before it may be tried again, if its run stops without a result
const CLAIM_MS = 10 * 60 * 1000
// After a failure, the wait before the next attempt doubles from this
const RETRY_MS = 60 * 1000

const iso = (ms: number) => new Date(ms).toISOString()

export interface PageTextRun {
  listed: number
  indexed: number
  skipped: number
  failed: number
}

export async function runPageText(backend: Backend, now = Date.now()): Promise<PageTextRun> {
  const run: PageTextRun = { listed: 0, indexed: 0, skipped: 0, failed: 0 }
  run.listed = await listPages(backend, now)
  await indexPages(backend, now, run)
  return run
}

// Put the current version's HTML pages of Sites not yet listed into page_text_jobs
async function listPages(backend: Backend, now: number): Promise<number> {
  const db = backend.db.orm
  const unlisted = await db
    .select({ id: sites.id })
    .from(sites)
    .where(sql`${sites.textQueued} IS NOT ${sites.version}`)
    .limit(LIST_PER_RUN)
  const current = sql`(select ${sites.version} from ${sites} where ${sites.id} = ${versionFiles.siteId})`
  for (const { id } of unlisted) {
    await backend.db.atomic([
      // sites.version can fall behind if an older Worker saved between the migration and the
      // deploy; the list is taken from the version that is really the latest
      db
        .update(sites)
        .set({
          version: sql`(select max(${versions.version}) from ${versions} where ${versions.siteId} = ${id})`,
        })
        .where(
          and(
            eq(sites.id, id),
            sql`exists (select 1 from ${versions} where ${versions.siteId} = ${id})`,
            sql`${sites.version} IS NOT (select max(${versions.version}) from ${versions} where ${versions.siteId} = ${id})`,
          ),
        ),
      db
        .delete(pageTextJobs)
        .where(
          and(
            eq(pageTextJobs.siteId, id),
            sql`${pageTextJobs.version} IS NOT (select ${sites.version} from ${sites} where ${sites.id} = ${id})`,
          ),
        ),
      db
        .insert(pageTextJobs)
        .select(
          db
            .select({
              siteId: versionFiles.siteId,
              version: versionFiles.version,
              path: versionFiles.path,
              objectKey: versionFiles.objectKey,
              size: versionFiles.size,
              position:
                sql<number>`case when ${versionFiles.path} = (select ${sites.entryPath} from ${sites} where ${sites.id} = ${id}) then 0 else 1 end`.as(
                  'position',
                ),
              attempts: sql<number>`0`.as('attempts'),
              nextAt: sql<string>`${iso(now)}`.as('next_at'),
              claim: sql<null>`null`.as('claim'),
              state: sql<'pending'>`'pending'`.as('state'),
            })
            .from(versionFiles)
            .where(
              and(
                eq(versionFiles.siteId, id),
                sql`${versionFiles.version} = ${current}`,
                sql`${versionFiles.contentType} like 'text/html%'`,
              ),
            )
            .orderBy(sql`position`, asc(versionFiles.path))
            .limit(PAGE_TEXT_MAX_PAGES),
        )
        .onConflictDoNothing(),
      db
        .update(sites)
        .set({ textQueued: sql`${sites.version}` })
        .where(eq(sites.id, id)),
    ])
  }
  return unlisted.length
}

async function indexPages(backend: Backend, now: number, run: PageTextRun): Promise<void> {
  const db = backend.db.orm
  const due = await db
    .select({
      siteId: pageTextJobs.siteId,
      version: pageTextJobs.version,
      path: pageTextJobs.path,
      attempts: pageTextJobs.attempts,
      size: pageTextJobs.size,
    })
    .from(pageTextJobs)
    .where(and(eq(pageTextJobs.state, 'pending'), lte(pageTextJobs.nextAt, iso(now))))
    .orderBy(asc(pageTextJobs.nextAt), asc(pageTextJobs.position))
    .limit(PAGES_PER_RUN)

  let bytes = 0
  for (const job of due) {
    // Stop before a page that would take the run past its budget (the first page always fits)
    const length = Math.min(job.size, TEXT_INPUT_MAX_BYTES)
    if (bytes > 0 && bytes + length > BYTES_PER_RUN) break
    const key = and(
      eq(pageTextJobs.siteId, job.siteId),
      eq(pageTextJobs.version, job.version),
      eq(pageTextJobs.path, job.path),
      eq(pageTextJobs.state, 'pending'),
    )
    // Decided before an attempt: a run stopped for CPU time never gets past one
    if (job.attempts >= PAGE_TEXT_MAX_ATTEMPTS) {
      await db.update(pageTextJobs).set({ state: 'skipped' }).where(key)
      run.skipped++
      continue
    }
    // Claim the job. Only what this update returns is used: between the select above and here the
    // Site may have been deleted and made again with the same id, and then the row claimed is the
    // new one, with its own object
    const claim = crypto.randomUUID()
    const [claimed] = await db
      .update(pageTextJobs)
      .set({
        attempts: sql`${pageTextJobs.attempts} + 1`,
        nextAt: iso(now + CLAIM_MS),
        claim,
      })
      .where(key)
      .returning({ objectKey: pageTextJobs.objectKey, size: pageTextJobs.size })
    if (!claimed) continue
    // The claimed row may be a newer job than the one selected (a Site made again with the same id)
    const read = Math.min(claimed.size, TEXT_INPUT_MAX_BYTES)
    bytes += read
    try {
      const body = await readStart(backend, claimed.objectKey, read)
      const text = body === null ? '' : htmlToText(body).text
      await writePageText(backend, { ...job, claim }, text)
      run.indexed++
    } catch (e) {
      console.error('page text: indexing failed', job.siteId, job.path, e)
      run.failed++
      await db
        .update(pageTextJobs)
        .set({ nextAt: iso(now + RETRY_MS * 2 ** job.attempts) })
        .where(and(key, eq(pageTextJobs.claim, claim)))
    }
  }
}

// The start of an object as text, at most length bytes. null if the object is gone
async function readStart(backend: Backend, key: string, length: number): Promise<string | null> {
  const obj = await backend.blobs.get(key, { range: { offset: 0, length } })
  if (!obj || !('body' in obj)) return null
  // A cut in the middle of a character becomes one replacement character
  return new TextDecoder().decode(await obj.arrayBuffer())
}

// Write a page's text, replacing the Site's rows of older versions, in one batch. Every statement
// holds only while the job is still pending with this attempt's claim and the Site is still at the
// job's version; marking the job done comes last, since the statements before it check that it is
// still pending
export async function writePageText(
  backend: Backend,
  job: { siteId: string; version: number; path: string; claim: string },
  text: string,
): Promise<void> {
  const db = backend.db.orm
  const holds = sql`exists (select 1 from ${pageTextJobs} where ${pageTextJobs.siteId} = ${job.siteId}
    and ${pageTextJobs.version} = ${job.version} and ${pageTextJobs.path} = ${job.path}
    and ${pageTextJobs.state} = 'pending' and ${pageTextJobs.claim} = ${job.claim})
    and exists (select 1 from ${sites} where ${sites.id} = ${job.siteId}
    and ${sites.version} = ${job.version})`
  await backend.db.atomic([
    db
      .delete(pageText)
      .where(
        and(
          eq(pageText.siteId, job.siteId),
          sql`(${pageText.version} <> ${job.version} or ${pageText.path} = ${job.path})`,
          holds,
        ),
      ),
    db.insert(pageText).select(
      db
        .select({
          siteId: sql<string>`${job.siteId}`.as('site_id'),
          version: sql<number>`${job.version}`.as('version'),
          path: sql<string>`${job.path}`.as('path'),
          body: sql<string>`${text}`.as('body'),
        })
        .from(sites)
        .where(and(eq(sites.id, job.siteId), holds)),
    ),
    db
      .update(pageTextJobs)
      .set({ state: 'done' })
      .where(
        and(
          eq(pageTextJobs.siteId, job.siteId),
          eq(pageTextJobs.version, job.version),
          eq(pageTextJobs.path, job.path),
          holds,
        ),
      ),
  ])
}

// How many Sites the index has not caught up with: their current version is not listed yet, or
// some of its pages are still pending
export async function pageTextBehind(backend: Backend): Promise<number> {
  const [row] = await backend.db.orm.select({ value: sql<number>`count(*)` }).from(
    sql`(select ${sites.id} from ${sites} where ${sites.textQueued} IS NOT ${sites.version}
        union select ${pageTextJobs.siteId} from ${pageTextJobs} where ${pageTextJobs.state} = 'pending')`,
  )
  return Number(row?.value ?? 0)
}
