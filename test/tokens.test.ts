import { env, SELF } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Scope } from '../shared/api'
import { createToken } from '../src/lib/client-tokens'
import { testBackend, upload } from './helpers'

// Client tokens, their scopes, and the browser login (ADR-017). Without a Bearer header the test
// backend treats a request as the admin's browser session

const CSRF = { 'X-Drop-Request': '1' }
const JSON_HEADERS = { ...CSRF, 'Content-Type': 'application/json' }

async function tokenWith(...scopes: Scope[]): Promise<Record<string, string>> {
  const { token } = await createToken(testBackend(), { name: 'test', scopes })
  return { Authorization: `Bearer ${token}` }
}

const call = (path: string, init: RequestInit = {}) =>
  SELF.fetch(`https://drop.test/api${path}`, {
    ...init,
    headers: { ...JSON_HEADERS, ...(init.headers as Record<string, string>) },
  })

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

describe('scopes', () => {
  it('lets read list and read, and nothing more', async () => {
    const site = await upload('<h1>scoped</h1>', 'scoped-read.html')
    const read = await tokenWith('read')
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
    const write = await tokenWith('read', 'write')
    const patch = (headers: Record<string, string>, body: unknown) =>
      call(`/sites/${site.id}`, { method: 'PATCH', headers, body: JSON.stringify(body) })
    expect((await patch(write, { folderId: null })).status).toBe(200)
    expect((await patch(write, { published: true })).status).toBe(403)
    expect((await call(`/sites/${site.id}/share-link`, { headers: write })).status).toBe(403)

    const publish = await tokenWith('write', 'publish')
    expect((await call(`/sites/${site.id}/share-link`, { headers: publish })).status).toBe(200)
    expect((await patch(publish, { published: true })).status).toBe(200)
  })

  it('keeps the admin app iframe URLs and token management to the browser session', async () => {
    const site = await upload('<h1>scoped</h1>', 'scoped-session.html')
    const all = await tokenWith('read', 'write', 'publish', 'delete')
    for (const path of [`/sites/${site.id}/preview-url`, `/sites/${site.id}/history-base`]) {
      expect((await call(path, { headers: all })).status).toBe(403)
      expect((await call(path)).status).toBe(200)
    }
    expect((await call('/tokens', { headers: all })).status).toBe(403)
    const approve = await call('/auth/approve', {
      method: 'POST',
      headers: all,
      body: JSON.stringify({
        challenge: 'a'.repeat(64),
        port: 50000,
        name: 'x',
        scopes: ['delete'],
      }),
    })
    expect(approve.status).toBe(403)
  })

  it('refuses an unknown or revoked token', async () => {
    expect((await call('/sites', { headers: { Authorization: 'Bearer nope' } })).status).toBe(401)
    const created = await createToken(testBackend(), { name: 'revoke me', scopes: ['read'] })
    const bearer = { Authorization: `Bearer ${created.token}` }
    expect((await call('/sites', { headers: bearer })).status).toBe(200)

    const list = (await (await call('/tokens')).json()) as { tokens: { id: string }[] }
    expect(list.tokens.some((t) => t.id === created.row.id)).toBe(true)
    expect((await call(`/tokens/${created.row.id}`, { method: 'DELETE' })).status).toBe(204)
    expect((await call('/sites', { headers: bearer })).status).toBe(401)
  })

  it('stores only the hash of a token', async () => {
    const created = await createToken(testBackend(), { name: 'hashed', scopes: ['read'] })
    const row = await env.DB.prepare('SELECT token_hash FROM tokens WHERE id = ?')
      .bind(created.row.id)
      .first<{ token_hash: string }>()
    expect(row?.token_hash).toBe(await sha256Hex(created.token))
  })
})

describe('browser login', () => {
  async function approve(body: Record<string, unknown>): Promise<Response> {
    return call('/auth/approve', { method: 'POST', body: JSON.stringify(body) })
  }

  async function codeFor(verifier: string, scopes: Scope[] = ['read', 'write']) {
    const res = await approve({
      challenge: await sha256Hex(verifier),
      port: 49200,
      name: '  CLI on test  ',
      scopes,
    })
    expect(res.status).toBe(200)
    const { redirect } = (await res.json()) as { redirect: string }
    const url = new URL(redirect)
    expect(url.origin).toBe('http://127.0.0.1:49200')
    expect(url.pathname).toBe('/callback')
    return url.searchParams.get('code') as string
  }

  const exchange = (code: string, verifier: string) =>
    call('/auth/token', { method: 'POST', body: JSON.stringify({ code, verifier }) })

  it('trades an approved code and its verifier for a token, once', async () => {
    const verifier = crypto.randomUUID() + crypto.randomUUID()
    const code = await codeFor(verifier)
    const res = await exchange(code, verifier)
    expect(res.status).toBe(200)
    const body = (await res.json()) as { token: string; name: string; scopes: string[] }
    expect(body.name).toBe('CLI on test')
    expect(body.scopes).toEqual(['read', 'write'])
    expect(
      (await call('/sites', { headers: { Authorization: `Bearer ${body.token}` } })).status,
    ).toBe(200)
    expect((await exchange(code, verifier)).status).toBe(400)
  })

  it('uses up the code even when the verifier is wrong', async () => {
    const verifier = crypto.randomUUID() + crypto.randomUUID()
    const code = await codeFor(verifier)
    expect((await exchange(code, `${verifier}x`)).status).toBe(400)
    expect((await exchange(code, verifier)).status).toBe(400)
  })

  it('refuses an expired code', async () => {
    const verifier = crypto.randomUUID() + crypto.randomUUID()
    const code = await codeFor(verifier)
    await env.DB.prepare('UPDATE auth_codes SET expires_at = ?')
      .bind(new Date(0).toISOString())
      .run()
    expect((await exchange(code, verifier)).status).toBe(400)
  })

  it('checks what is approved', async () => {
    const good = { challenge: 'a'.repeat(64), port: 49200, name: 'cli', scopes: ['read'] }
    for (const bad of [
      { ...good, port: 80 },
      { ...good, port: 70000 },
      { ...good, challenge: 'nothex' },
      { ...good, name: '   ' },
      { ...good, scopes: [] },
      { ...good, scopes: ['admin'] },
    ]) {
      expect((await approve(bad)).status, JSON.stringify(bad)).toBe(400)
    }
  })

  it('still needs the CSRF header on the exchange', async () => {
    const res = await SELF.fetch('https://drop.test/api/auth/token', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'x', verifier: 'y'.repeat(43) }),
    })
    expect(res.status).toBe(403)
  })
})
