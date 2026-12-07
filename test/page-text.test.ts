import { env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { SiteListResponse } from '../shared/api'
import {
  PAGE_TEXT_MAX_ATTEMPTS,
  PAGE_TEXT_MAX_PAGES,
  runPageText,
  writePageText,
} from '../src/lib/page-text'
import { objectPrefix } from '../src/lib/r2'
import { searchTerms } from '../src/lib/search'
import { addFile, CSRF, JSON_HEADERS, patchTree, sha256Hex, testBackend, upload } from './helpers'

// Searching Sites by the text of their pages (ADR-026)

const search = async (q: string): Promise<SiteListResponse> => {
  const res = await SELF.fetch(`https://drop.test/api/sites?q=${encodeURIComponent(q)}`, {
    headers: CSRF,
  })
  expect(res.status).toBe(200)
  return res.json()
}
const ids = (r: SiteListResponse) => r.sites.map((s) => s.id)
// Run the scheduled task until nothing is left to do
const indexAll = async (now = Date.now()) => {
  for (let i = 0; i < 50; i++) {
    const run = await runPageText(testBackend(), now)
    if (run.listed + run.indexed + run.skipped + run.failed === 0) return
  }
  throw new Error('the index never caught up')
}
// Put an object for a Site and describe it as a file of a tree
const treeFile = async (id: string, path: string, body: string) => {
  const bytes = new TextEncoder().encode(body)
  const sha256 = await sha256Hex(bytes)
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}/objects/${sha256}`, {
    method: 'PUT',
    headers: CSRF,
    body: bytes,
  })
  expect([200, 201]).toContain(res.status)
  return { path, sha256, size: bytes.length }
}
const sql = (query: string, ...params: (string | number)[]) =>
  env.DB.prepare(query)
    .bind(...params)
    .all<Record<string, unknown>>()
    .then((r) => r.results)

describe('page text search', () => {
  it('finds Sites by Japanese and English words in their pages, once indexed', async () => {
    const a = await upload(
      '<title>ノート</title><h1>送信経路</h1><p>トレースを Datadog の経路で送る。🍣と猫</p>',
      'pt-a.html',
    )
    const b = await upload('<title>other</title><p>経路だけがある</p>', 'pt-b.html')
    const before = await search('Datadog')
    expect(ids(before)).not.toContain(a.id)
    expect(before.indexing).toBeGreaterThan(0)

    await indexAll()
    expect((await search('Datadog')).indexing).toBe(0)
    const hit = await search('トレース')
    expect(ids(hit)).toEqual([a.id])
    expect(hit.sites[0]?.match).toMatchObject({ path: 'index.html' })
    expect(hit.sites[0]?.match?.snippet).toContain('トレース')
    // Every word must be in the page; two-character words and emoji go through LIKE
    expect(ids(await search('経路 datadog'))).toEqual([a.id])
    expect(ids(await search('経路')).sort()).toEqual([a.id, b.id].sort())
    const short = await search('🍣と')
    expect(ids(short)).toEqual([a.id])
    expect(short.sites[0]?.match?.snippet).toContain('🍣と猫')
    // A Site found by its title carries no match
    const byTitle = await search('ノート')
    expect(byTitle.sites.find((s) => s.id === a.id)?.match).toBeUndefined()
  })

  it('reads no input as an FTS5 operator or a LIKE wildcard', async () => {
    await upload('<p>alpha only here</p>', 'pt-alpha.html')
    await upload('<p>bravo only here</p>', 'pt-bravo.html')
    await upload('<p>100% sure, a_b</p>', 'pt-percent.html')
    await indexAll()
    expect(searchTerms('alpha"OR"bravo').match).toBe('"alpha""OR""bravo"')
    for (const q of [
      'alpha"OR"bravo',
      'alpha OR bravo',
      'alph*',
      'NEAR(alpha bravo)',
      '"',
      'e%e',
      'y_s',
    ]) {
      const res = await search(q)
      expect(res.sites.length, q).toBe(0)
    }
    // % and _ match only themselves
    for (const q of ['0%', 'a_b']) expect((await search(q)).sites, q).toHaveLength(1)
    // A long query is not refused (D1 limits LIKE patterns), and many short words stay within
    // D1's bound parameters
    expect((await search('あ'.repeat(40))).sites).toEqual([])
    expect((await search(Array.from({ length: 120 }, () => 'ab').join(' '))).sites).toEqual([])
  })

  it('never matches the text of an older version, and indexes the new one', async () => {
    const site = await upload('<p>firstword appears</p>', 'pt-versions.html')
    await indexAll()
    expect(ids(await search('firstword'))).toEqual([site.id])
    const res = await patchTree(site.id, { put: { 'index.html': '<p>secondword appears</p>' } })
    expect(res.status).toBe(200)
    expect(ids(await search('firstword'))).toEqual([])
    expect(ids(await search('secondword'))).toEqual([])
    await indexAll()
    expect(ids(await search('secondword'))).toEqual([site.id])
    expect(ids(await search('firstword'))).toEqual([])
    const rows = await sql('select version from page_text where site_id = ?', site.id)
    expect(rows).toEqual([{ version: 2 }])
  })

  it('indexes the Entry first and at most a fixed number of pages', async () => {
    const site = await upload('<p>entrypage text</p>', 'pt-many.html')
    for (let i = 0; i < PAGE_TEXT_MAX_PAGES + 2; i++) {
      await addFile(site.id, `p/${String(i).padStart(2, '0')}.html`, `<p>subpage${i}</p>`)
    }
    await addFile(site.id, 'style.css', 'p{}')
    await indexAll()
    const jobs = await sql(
      "select path, state from page_text_jobs where site_id = ? and state = 'done'",
      site.id,
    )
    expect(jobs).toHaveLength(PAGE_TEXT_MAX_PAGES)
    expect(jobs.map((j) => j.path)).toContain('index.html')
    expect(jobs.map((j) => j.path)).not.toContain('style.css')
    expect(ids(await search('entrypage'))).toEqual([site.id])
    // Every done job has its text
    const missing = await sql(
      `select j.path from page_text_jobs j where j.state = 'done' and not exists
        (select 1 from page_text p where p.site_id = j.site_id and p.version = j.version and p.path = j.path)`,
    )
    expect(missing).toEqual([])
  })

  it('retries a failed page later, and skips one that keeps failing', async () => {
    const site = await upload('<p>retrytext</p>', 'pt-retry.html')
    await indexAll()
    const [job] = await sql('select * from page_text_jobs where site_id = ?', site.id)
    // Make the job pending again with an object that cannot be read
    await sql(
      "update page_text_jobs set state = 'pending', object_key = 'nowhere', attempts = 0, next_at = '1970-01-01T00:00:00.000Z' where site_id = ?",
      site.id,
    )
    // A missing object is indexed as empty, not retried
    await indexAll()
    expect(
      (await sql('select state from page_text_jobs where site_id = ?', site.id))[0]?.state,
    ).toBe('done')
    expect(job).toBeDefined()
    // A job claimed by a run that never finished is retried after its claim expires, and skipped
    // once it has used its attempts
    await sql(
      "update page_text_jobs set state = 'pending', attempts = ?, next_at = '1970-01-01T00:00:00.000Z' where site_id = ?",
      PAGE_TEXT_MAX_ATTEMPTS,
      site.id,
    )
    const run = await runPageText(testBackend())
    expect(run.skipped).toBe(1)
    expect(
      (await sql('select state from page_text_jobs where site_id = ?', site.id))[0]?.state,
    ).toBe('skipped')
  })

  it('writes nothing once the claim, the version or the Site itself has changed', async () => {
    const site = await upload('<p>racetext</p>', 'pt-race.html')
    await indexAll()
    // As if an attempt holding the claim 'mine' were still reading the page
    const reopen = (claim: string) =>
      Promise.all([
        sql(
          "update page_text_jobs set state = 'pending', claim = ? where site_id = ?",
          claim,
          site.id,
        ),
        sql('delete from page_text where site_id = ?', site.id),
      ])
    await reopen('mine')
    const job = { siteId: site.id, version: 1, path: 'index.html' }
    const pending = async () =>
      (await sql('select state from page_text_jobs where site_id = ?', site.id))[0]?.state
    // Another attempt has claimed the job since
    await writePageText(testBackend(), { ...job, claim: 'not-mine' }, 'stale')
    expect(await pending()).toBe('pending')
    // The Site was saved again
    await writePageText(testBackend(), { ...job, version: 2, claim: 'mine' }, 'stale')
    expect(await sql('select site_id from page_text where site_id = ?', site.id)).toEqual([])
    // The Site was deleted, and made again with the same id
    const del = await SELF.fetch(`https://drop.test/api/sites/${site.id}`, {
      method: 'DELETE',
      headers: CSRF,
    })
    expect(del.status).toBe(204)
    expect(await sql('select * from page_text_jobs where site_id = ?', site.id)).toEqual([])
    // The Site's objects are deleted after the response; wait for that before making it again, or
    // the cleanup takes the new Site's object too
    for (let i = 0; i < 100; i++) {
      if ((await env.BUCKET.list({ prefix: objectPrefix(site.id) })).objects.length === 0) break
      await new Promise((r) => setTimeout(r, 10))
    }
    const again = await SELF.fetch(`https://drop.test/api/sites/${site.id}/tree`, {
      method: 'PUT',
      headers: JSON_HEADERS,
      body: JSON.stringify({
        entry: 'index.html',
        files: [await treeFile(site.id, 'index.html', '<p>newsite</p>')],
        create: { sourceName: `pt-race-again-${crypto.randomUUID()}` },
      }),
    })
    expect(again.status, await again.clone().text()).toBe(201)
    await indexAll()
    // The new Site's job is claimed by its own attempt; the old attempt's result is not written
    await reopen('theirs')
    await writePageText(testBackend(), { ...job, claim: 'mine' }, 'stale')
    expect(await sql('select body from page_text where site_id = ?', site.id)).toEqual([])
    expect(await pending()).toBe('pending')
    await sql(
      "update page_text_jobs set next_at = '1970-01-01T00:00:00.000Z' where site_id = ?",
      site.id,
    )
    await indexAll()
    expect(await sql('select body from page_text where site_id = ?', site.id)).toEqual([
      { body: 'newsite' },
    ])
  })
})
