import { SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Scope } from '../shared/api'
import { TEST_SCOPES_HEADER } from '../src/middleware/admin'
import { upload } from './helpers'

// What each admin API route lets a caller with scopes do (src/middleware/scope.ts). An AI client
// through the MCP server holds scopes; the admin may do everything. The test backend takes the
// scopes from a header that only it reads (testAuth); without it the request is the admin

const CSRF = { 'X-Drop-Request': '1' }
const JSON_HEADERS = { ...CSRF, 'Content-Type': 'application/json' }

const scopes = (...list: Scope[]): Record<string, string> => ({
  [TEST_SCOPES_HEADER]: list.join(','),
})

const call = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`https://drop.test/api${path}`, {
    ...init,
    headers: { ...JSON_HEADERS, ...(init.headers as Record<string, string>) },
  })

describe('scopes', () => {
  it('lets read list and read, and nothing more', async () => {
    const site = await upload('<h1>scoped</h1>', 'scoped-read.html')
    const read = scopes('read')
    expect((await call('/sites', { headers: read })).status).toBe(200)
    expect((await call(`/sites/${site.id}/versions`, { headers: read })).status).toBe(200)
    expect((await call('/folders', { headers: read })).status).toBe(200)
    const post = await call('/folders', {
      method: 'POST',
      headers: read,
      body: JSON.stringify({ name: `read-${crypto.randomUUID()}` }),
    })
    expect(post.status).toBe(403)
    expect((await call(`/sites/${site.id}`, { method: 'DELETE', headers: read })).status).toBe(403)
  })

  it('needs publish, on top of write, to change visibility or issue a share link', async () => {
    const site = await upload('<h1>scoped</h1>', 'scoped-write.html')
    const write = scopes('read', 'write')
    const patch = (headers: Record<string, string>, body: unknown) =>
      call(`/sites/${site.id}`, { method: 'PATCH', headers, body: JSON.stringify(body) })
    expect((await patch(write, { folderId: null })).status).toBe(200)
    expect((await patch(write, { published: true })).status).toBe(403)
    expect((await call(`/sites/${site.id}/share-link`, { headers: write })).status).toBe(403)

    const publish = scopes('write', 'publish')
    expect((await call(`/sites/${site.id}/share-link`, { headers: publish })).status).toBe(200)
    expect((await patch(publish, { published: true })).status).toBe(200)
  })

  it('keeps the admin app iframe URLs to the admin', async () => {
    const site = await upload('<h1>scoped</h1>', 'scoped-session.html')
    const all = scopes('read', 'write', 'publish', 'delete')
    for (const path of [`/sites/${site.id}/preview-url`, `/sites/${site.id}/history-base`]) {
      expect((await call(path, { headers: all })).status).toBe(403)
      expect((await call(path)).status).toBe(200)
    }
  })

  it('has no token or login routes any more', async () => {
    for (const path of ['/tokens', '/auth/approve', '/auth/token']) {
      expect((await call(path, { method: 'POST', body: '{}' })).status).toBe(404)
    }
  })
})
