import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { SiteMeta } from '../shared/api'
import { CSRF, JSON_HEADERS, patchTree, sha256Hex } from './helpers'

// Server behavior clients rely on when they edit a Site: base in PUT /tree (ADR-011), and the
// committed Version's number

async function putObjects(id: string, files: Record<string, string>) {
  const listed = []
  for (const [path, body] of Object.entries(files)) {
    const sha256 = await sha256Hex(body)
    const res = await SELF.fetch(`https://drop.test/api/sites/${id}/objects/${sha256}`, {
      method: 'PUT',
      headers: CSRF,
      body,
    })
    expect([200, 201]).toContain(res.status)
    listed.push({ path, sha256, size: new TextEncoder().encode(body).length })
  }
  return listed
}

async function putTree(id: string, body: Record<string, unknown>): Promise<Response> {
  return SELF.fetch(`https://drop.test/api/sites/${id}/tree`, {
    method: 'PUT',
    headers: JSON_HEADERS,
    body: JSON.stringify(body),
  })
}

async function versionCount(id: string): Promise<number> {
  const res = await SELF.fetch(`https://drop.test/api/sites/${id}/versions`, { headers: CSRF })
  return ((await res.json()) as { versions: unknown[] }).versions.length
}

async function createSite(files: Record<string, string>): Promise<string> {
  const id = crypto.randomUUID()
  const res = await putTree(id, {
    entry: 'index.html',
    files: await putObjects(id, files),
    create: { sourceName: `sync-${id.slice(0, 8)}` },
  })
  expect(res.status).toBe(201)
  expect(((await res.json()) as SiteMeta).version).toBe(1)
  return id
}

describe('PUT /api/sites/:id/tree with base', () => {
  it('commits when base is the latest and answers the new version number', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    const res = await putTree(id, {
      base: 1,
      entry: 'index.html',
      files: await putObjects(id, { 'index.html': 'v2', 'a.css': 'x' }),
    })
    expect(res.status).toBe(200)
    expect(((await res.json()) as SiteMeta).version).toBe(2)
  })

  it('answers 409 and commits nothing when base is not the latest', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    const files = await putObjects(id, { 'index.html': 'v2' })
    expect((await putTree(id, { base: 1, entry: 'index.html', files })).status).toBe(200)
    // Send with base: 1 again (a push from a stale local copy after another machine committed v2
    // first)
    const stale = await putTree(id, {
      base: 1,
      entry: 'index.html',
      files: await putObjects(id, { 'index.html': 'stale' }),
    })
    expect(stale.status).toBe(409)
    expect(await versionCount(id)).toBe(2)
  })

  it('rejects a malformed base and base together with create', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    const files = await putObjects(id, { 'index.html': 'v2' })
    for (const base of [0, -1, 1.5, '1', null]) {
      expect((await putTree(id, { base, entry: 'index.html', files })).status, String(base)).toBe(
        400,
      )
    }
    const other = crypto.randomUUID()
    const res = await putTree(other, {
      base: 1,
      entry: 'index.html',
      files: await putObjects(other, { 'index.html': 'x' }),
      create: { sourceName: 'with-base' },
    })
    expect(res.status).toBe(400)
  })

  it('refuses a change without base', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    const res = await putTree(id, {
      entry: 'index.html',
      files: await putObjects(id, { 'index.html': 'v2' }),
    })
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toBe(
      'base is required to change a site',
    )
    expect(await versionCount(id)).toBe(1)
  })
})

describe('version numbers in responses', () => {
  it('lists the current version of each site', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    await putTree(id, {
      base: 1,
      entry: 'index.html',
      files: await putObjects(id, { 'index.html': 'v2' }),
    })
    const res = await SELF.fetch(
      `https://drop.test/api/sites?sourceName=${encodeURIComponent(`sync-${id.slice(0, 8)}`)}`,
      { headers: CSRF },
    )
    const { sites } = (await res.json()) as { sites: SiteMeta[] }
    expect(sites.find((s) => s.id === id)?.version).toBe(2)
  })

  it('answers the current version from GET and PATCH /sites/:id', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    await patchTree(id, { put: { 'b.css': 'y' } })
    const got = await SELF.fetch(`https://drop.test/api/sites/${id}`, { headers: CSRF })
    expect(((await got.json()) as SiteMeta).version).toBe(2)
    const patched = await SELF.fetch(`https://drop.test/api/sites/${id}`, {
      method: 'PATCH',
      headers: JSON_HEADERS,
      body: JSON.stringify({ folderId: null }),
    })
    expect(((await patched.json()) as SiteMeta).version).toBe(2)
  })

  it('answers the new version from PATCH /tree', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    const res = await patchTree(id, { put: { 'b.css': 'y' } })
    expect(res.status).toBe(200)
    expect(((await res.json()) as SiteMeta).version).toBe(2)
  })
})

describe('PUT /api/sites/:id/file with base', () => {
  const putFile = (id: string, html: string, base?: number) => {
    const form = new FormData()
    form.append('file', new File([html], 'page.html', { type: 'text/html' }))
    if (base !== undefined) form.append('base', String(base))
    return SELF.fetch(`https://drop.test/api/sites/${id}/file`, {
      method: 'PUT',
      headers: CSRF,
      body: form,
    })
  }

  it('needs base, refuses a stale one, and commits on the latest', async () => {
    const id = await createSite({ 'index.html': 'v1' })
    expect((await putFile(id, '<h1>no base</h1>')).status).toBe(400)
    const ok = await putFile(id, '<h1>v2</h1>', 1)
    expect(ok.status).toBe(200)
    expect(((await ok.json()) as SiteMeta).version).toBe(2)
    expect((await putFile(id, '<h1>stale</h1>', 1)).status).toBe(409)
    expect(await versionCount(id)).toBe(2)
  })
})
