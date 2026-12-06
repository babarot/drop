// Checks drop's own token authentication (src/backend/token-auth.ts) over real HTTP against a drop
// on the Bun backend. The same authentication as on Workers. Runs only in the Bun
// project

import { Database } from 'bun:sqlite'
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Hono } from 'hono'
import { afterEach, describe, expect, it } from 'vitest'
import { app } from '../../src/app'
import { applyMigrations, bunBackend } from '../../src/backend/bun'
import { SESSION_COOKIE, tokenAuth } from '../../src/backend/token-auth'
import type { DropEnv } from '../../src/backend/types'

const TOKEN = 't'.repeat(48)
const SECRET = 's'.repeat(48)
const API = { 'X-Drop-Request': '1' }

const stops: (() => void)[] = []
afterEach(() => {
  for (const stop of stops.splice(0)) stop()
})

function start(adminToken = TOKEN): string {
  const raw = new Database(':memory:')
  const dir = join(import.meta.dirname, '../../migrations')
  applyMigrations(
    raw,
    readdirSync(dir).map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') })),
  )
  const backend = bunBackend({
    raw,
    blobsDir: mkdtempSync(join(tmpdir(), 'drop-token-')),
    auth: tokenAuth({ adminToken, sessionSecret: SECRET }),
    assets: { fetch: async () => new Response('<!doctype html>') },
    previewSecret: 'p'.repeat(48),
  })
  const server = new Hono<DropEnv>()
  server.use('*', async (c, next) => {
    c.set('backend', backend)
    await next()
  })
  server.route('/', app)
  const bun = Bun.serve({ hostname: '127.0.0.1', port: 0, fetch: server.fetch })
  stops.push(() => bun.stop(true))
  return `http://127.0.0.1:${bun.port}`
}

async function login(url: string, token = TOKEN, origin = url) {
  return fetch(`${url}/login`, {
    method: 'POST',
    redirect: 'manual',
    headers: { Origin: origin, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  })
}

const cookieOf = (res: Response) => (res.headers.get('Set-Cookie') ?? '').split(';')[0] as string

const sha256Hex = async (text: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('')

async function hmacHex(secret: string, text: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(text))
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

describe('browser login', () => {
  it('shows a script-free login form', async () => {
    const url = start()
    const res = await fetch(`${url}/login`)
    expect(res.status).toBe(200)
    const html = await res.text()
    expect(html).toContain('type="password"')
    // The drop serve hint is only for drop serve
    expect(html).not.toContain('admin-token file')
    expect(res.headers.get('Content-Security-Policy')).toContain("default-src 'none'")
    // Not no-referrer: with it, a browser posts the form with Origin: null, which the login refuses
    expect(res.headers.get('Referrer-Policy')).toBe('same-origin')
  })

  it('sets a strict, http-only cookie for the right token and refuses a wrong one', async () => {
    const url = start()
    expect((await login(url, 'wrong')).status).toBe(401)
    const res = await login(url)
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/sites')
    const setCookie = res.headers.get('Set-Cookie') ?? ''
    expect(setCookie).toContain('HttpOnly')
    expect(setCookie).toContain('SameSite=Strict')
    // http, so no Secure (Workers over https sets it)
    expect(setCookie).not.toContain('Secure')
    const cookie = cookieOf(res)
    expect((await fetch(`${url}/api/sites`, { headers: { ...API, Cookie: cookie } })).status).toBe(
      200,
    )
  })

  it('returns to the admin app page that sent the browser to the login, and nowhere else', async () => {
    const url = start()
    const form = await (
      await fetch(`${url}/login?next=${encodeURIComponent('/sites/authorize?port=1')}`)
    ).text()
    expect(form).toContain('value="/sites/authorize?port=1"')
    const post = (next: string) =>
      fetch(`${url}/login`, {
        method: 'POST',
        redirect: 'manual',
        headers: { Origin: url, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ token: TOKEN, next }),
      })
    expect((await post('/sites/authorize?port=1')).headers.get('Location')).toBe(
      '/sites/authorize?port=1',
    )
    for (const next of [
      'https://evil.example',
      '//evil.example',
      '/sitesx',
      '/sites\\@evil',
      '/api/x',
    ]) {
      expect((await post(next)).headers.get('Location'), next).toBe('/sites')
    }
  })

  it('refuses a login or logout posted from another origin', async () => {
    const url = start()
    expect((await login(url, TOKEN, 'https://evil.example')).status).toBe(403)
    const res = await fetch(`${url}/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: 'https://evil.example' },
    })
    expect(res.status).toBe(403)
  })

  it('logs out by clearing the cookie', async () => {
    const url = start()
    const res = await fetch(`${url}/logout`, {
      method: 'POST',
      redirect: 'manual',
      headers: { Origin: url, Cookie: cookieOf(await login(url)) },
    })
    expect(res.status).toBe(302)
    expect(res.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('checks the expiry of the cookie on the server and refuses forged ones', async () => {
    const url = start()
    const past = Math.floor(Date.now() / 1000) - 60
    const expired = `${SESSION_COOKIE}=${past}.${await hmacHex(SECRET, `drop-session:${past}`)}`
    const future = Math.floor(Date.now() / 1000) + 3600
    const forged = `${SESSION_COOKIE}=${future}.${'0'.repeat(64)}`
    const otherSecret = `${SESSION_COOKIE}=${future}.${await hmacHex('x'.repeat(48), `drop-session:${future}`)}`
    for (const cookie of [expired, forged, otherSecret]) {
      expect(
        (await fetch(`${url}/api/sites`, { headers: { ...API, Cookie: cookie } })).status,
      ).toBe(401)
    }
  })
})

describe('client tokens and misconfiguration', () => {
  it('never accepts the admin token as a bearer', async () => {
    const url = start()
    const bearer = { Authorization: `Bearer ${TOKEN}` }
    expect((await fetch(`${url}/api/sites`, { headers: { ...API, ...bearer } })).status).toBe(401)
  })

  it('gives a client its token through the browser login, with no credential on the exchange', async () => {
    const url = start()
    const cookie = cookieOf(await login(url))
    const verifier = 'v'.repeat(64)
    const challenge = await sha256Hex(verifier)
    const approve = await fetch(`${url}/api/auth/approve`, {
      method: 'POST',
      headers: { ...API, Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge, port: 49152, name: 'test cli', scopes: ['read'] }),
    })
    expect(approve.status).toBe(200)
    const { redirect } = (await approve.json()) as { redirect: string }
    const callback = new URL(redirect)
    expect(callback.origin).toBe('http://127.0.0.1:49152')
    const code = callback.searchParams.get('code') as string

    const exchange = (v: string) =>
      fetch(`${url}/api/auth/token`, {
        method: 'POST',
        headers: { ...API, 'Content-Type': 'application/json' },
        body: JSON.stringify({ code, verifier: v }),
      })
    const res = await exchange(verifier)
    expect(res.status).toBe(200)
    const { token, scopes } = (await res.json()) as { token: string; scopes: string[] }
    expect(scopes).toEqual(['read'])
    // The code works once
    expect((await exchange(verifier)).status).toBe(400)

    const bearer = { Authorization: `Bearer ${token}` }
    expect((await fetch(`${url}/api/sites`, { headers: { ...API, ...bearer } })).status).toBe(200)
    // Still needs X-Drop-Request
    expect((await fetch(`${url}/api/sites`, { headers: bearer })).status).toBe(403)
    // read does not reach the token list, which is for the browser session only
    expect((await fetch(`${url}/api/tokens`, { headers: { ...API, ...bearer } })).status).toBe(403)
    // A bad bearer is refused even next to a good session cookie
    const mixed = { ...API, Cookie: cookie, Authorization: 'Bearer nope' }
    expect((await fetch(`${url}/api/sites`, { headers: mixed })).status).toBe(401)
  })

  it('locks everyone out when the admin token is too short', async () => {
    const short = 'short-token'
    const url = start(short)
    const bearer = { Authorization: `Bearer ${short}` }
    expect((await fetch(`${url}/api/sites`, { headers: { ...API, ...bearer } })).status).toBe(503)
    expect((await login(url, short)).status).toBe(503)
  })
})
