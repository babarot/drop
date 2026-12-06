// Checks drop serve (cli/serve.ts, src/backend/serve-auth.ts) over real HTTP. Runs only in the Bun
// project

import { mkdirSync, mkdtempSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { seedSites } from '../../cli/seed'
import { type LocalServer, startServer } from '../../cli/serve'
import { isLocalHost, SESSION_COOKIE } from '../../src/backend/serve-auth'

const API = { 'X-Drop-Request': '1' }

let server: LocalServer | null = null
let dataDir: string

function start(dir = mkdtempSync(join(tmpdir(), 'drop-serve-'))): LocalServer {
  dataDir = dir
  server = startServer({ dataDir: dir, port: 0 })
  return server
}

afterEach(() => {
  server?.stop()
  server = null
})

async function login(s: LocalServer): Promise<string> {
  const res = await fetch(`${s.url}/login?code=${s.auth.issueLoginCode()}`, { redirect: 'manual' })
  expect(res.status).toBe(302)
  const cookie = res.headers.get('Set-Cookie') ?? ''
  expect(cookie).toContain('HttpOnly')
  expect(cookie).toContain('SameSite=Strict')
  return cookie.split(';')[0] as string
}

const sha256Hex = async (body: string) =>
  Array.from(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(body))),
    (b) => b.toString(16).padStart(2, '0'),
  ).join('')

// Create a private Site with an Entry and an image through the admin API, signed in as the admin
async function pushDemo(s: LocalServer): Promise<string> {
  const auth = { Cookie: await login(s) }
  const id = crypto.randomUUID()
  const files: Record<string, string> = {
    'index.html': '<title>Demo</title><img src="dot.svg">',
    'dot.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
  }
  const listed = []
  for (const [path, body] of Object.entries(files)) {
    const sha256 = await sha256Hex(body)
    const res = await fetch(`${s.url}/api/sites/${id}/objects/${sha256}`, {
      method: 'PUT',
      headers: { ...API, ...auth },
      body,
    })
    expect([200, 201]).toContain(res.status)
    listed.push({ path, sha256, size: new TextEncoder().encode(body).length })
  }
  const res = await fetch(`${s.url}/api/sites/${id}/tree`, {
    method: 'PUT',
    headers: { ...API, ...auth, 'Content-Type': 'application/json' },
    body: JSON.stringify({ entry: 'index.html', files: listed, create: { sourceName: 'demo' } }),
  })
  expect(res.status).toBe(201)
  return id
}

describe('authentication', () => {
  it('refuses the API without the session cookie, whatever else is sent', async () => {
    const s = start()
    expect((await fetch(`${s.url}/api/sites`, { headers: API })).status).toBe(401)
    const bearer = { Authorization: 'Bearer anything' }
    expect((await fetch(`${s.url}/api/sites`, { headers: { ...API, ...bearer } })).status).toBe(401)
    const forged = {
      Cookie: `${SESSION_COOKIE}=${Math.floor(Date.now() / 1000) + 60}.${'0'.repeat(64)}`,
    }
    expect((await fetch(`${s.url}/api/sites`, { headers: { ...API, ...forged } })).status).toBe(401)
  })

  it('logs the browser in once per code with a strict, http-only cookie', async () => {
    const s = start()
    const code = s.auth.issueLoginCode()
    const first = await fetch(`${s.url}/login?code=${code}`, { redirect: 'manual' })
    expect(first.status).toBe(302)
    expect(first.headers.get('Location')).toBe('/sites')
    const again = await fetch(`${s.url}/login?code=${code}`, { redirect: 'manual' })
    expect(again.status).toBe(403)
    const cookie = (first.headers.get('Set-Cookie') ?? '').split(';')[0] as string
    expect(cookie.startsWith(`${SESSION_COOKIE}=`)).toBe(true)
    expect(
      (await fetch(`${s.url}/api/sites`, { headers: { ...API, Cookie: cookie } })).status,
    ).toBe(200)
  })

  it('has no other way in than the one-time URL', async () => {
    const s = start()
    expect(await (await fetch(`${s.url}/login`)).text()).toContain('one-time admin login URL')
    expect((await fetch(`${s.url}/login?code=guess`, { redirect: 'manual' })).status).toBe(403)
    expect((await fetch(`${s.url}/login`, { method: 'POST' })).status).toBe(404)
  })

  it('logs out only on a same-origin POST', async () => {
    const s = start()
    const cookie = await login(s)
    const cross = await fetch(`${s.url}/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: 'https://evil.example' },
      redirect: 'manual',
    })
    expect(cross.status).toBe(403)
    const same = await fetch(`${s.url}/logout`, {
      method: 'POST',
      headers: { Cookie: cookie, Origin: s.url },
      redirect: 'manual',
    })
    expect(same.status).toBe(302)
    expect(same.headers.get('Set-Cookie')).toContain('Max-Age=0')
  })

  it('still needs X-Drop-Request with the cookie (CSRF)', async () => {
    const s = start()
    const cookie = await login(s)
    expect((await fetch(`${s.url}/api/sites`, { headers: { Cookie: cookie } })).status).toBe(403)
  })

  it('answers 403 to a Host other than this machine (DNS rebinding)', async () => {
    const s = start()
    const res = await fetch(`${s.url}/llms.txt`, { headers: { Host: 'evil.example' } })
    expect(res.status).toBe(403)
    expect(isLocalHost('127.0.0.1:8789')).toBe(true)
    expect(isLocalHost('localhost')).toBe(true)
    expect(isLocalHost('[::1]:8789')).toBe(true)
    expect(isLocalHost('127.0.0.1.evil.example')).toBe(false)
    expect(isLocalHost(undefined)).toBe(false)
  })
})

describe('serving', () => {
  it('does not treat a request without the cookie as the admin, even from this machine', async () => {
    const s = start()
    const id = await pushDemo(s)
    // Requests from a sandboxed iframe carry no cookie. From there, another private Site's files
    // must not be readable
    expect((await fetch(`${s.url}/p/${id}/f/dot.svg`)).status).toBe(404)
    expect((await fetch(`${s.url}/p/${id}`)).status).toBe(404)
    const cookie = await login(s)
    // The admin can open non-HTML files ("open in new tab" in the admin UI). Pages still require a
    // token
    expect(
      (await fetch(`${s.url}/p/${id}/f/dot.svg`, { headers: { Cookie: cookie } })).status,
    ).toBe(200)
    expect(
      (await fetch(`${s.url}/p/${id}/f/index.html`, { headers: { Cookie: cookie } })).status,
    ).toBe(404)
    const shell = await fetch(`${s.url}/p/${id}`, { headers: { Cookie: cookie } })
    expect(shell.status).toBe(200)
    const src = (await shell.text()).match(/src="(\/p\/[^"]+\/t\/[^"]+)"/)?.[1]
    expect(src).toBeDefined()
    const page = await fetch(`${s.url}${src}`)
    expect(page.status).toBe(200)
    expect(page.headers.get('Content-Security-Policy')).toContain('sandbox')
    expect(page.headers.get('Content-Security-Policy')).not.toContain('allow-same-origin')
  })

  it('serves the admin app, its assets and llms.txt', async () => {
    const s = start()
    expect((await fetch(`${s.url}/llms.txt`)).status).toBe(200)
    expect((await fetch(`${s.url}/llms.txt`).then((r) => r.text())).length).toBeGreaterThan(100)
    const shell = await fetch(`${s.url}/sites`)
    expect(shell.status).toBe(200)
    const asset = (await shell.text()).match(/\/sites\/assets\/[^"]+\.js/)?.[0]
    expect(asset).toBeDefined()
    expect((await fetch(`${s.url}${asset}`)).status).toBe(200)
  })

  it('keeps data and the browser session across restarts, with secrets readable only by the user', async () => {
    const s = start()
    const id = await pushDemo(s)
    const cookie = await login(s)
    s.stop()
    server = null
    const again = start(dataDir)
    const res = await fetch(`${again.url}/api/sites/${id}`, { headers: { ...API, Cookie: cookie } })
    expect(res.status).toBe(200)
    for (const name of ['session-secret', 'preview-secret']) {
      expect(statSync(join(dataDir, name)).mode & 0o077).toBe(0)
    }
  })
})

describe('seeding', () => {
  it('makes a Site from each HTML file and subdirectory, and writes nothing there', async () => {
    const s = start()
    const dir = mkdtempSync(join(tmpdir(), 'drop-seed-'))
    writeFileSync(join(dir, 'note.html'), '<title>Note</title>')
    mkdirSync(join(dir, 'deck'))
    writeFileSync(join(dir, 'deck', 'index.html'), '<title>Deck</title>')
    writeFileSync(join(dir, 'deck', '.DS_Store'), 'junk')
    writeFileSync(join(dir, 'readme.txt'), 'not a site')
    mkdirSync(join(dir, 'empty'))
    const skipped: string[] = []
    const created = await seedSites(s.backend, dir, (line) => skipped.push(line))
    expect(created).toBe(2)
    expect(skipped).toEqual([expect.stringContaining('skipped empty')])

    const cookie = await login(s)
    const res = await fetch(`${s.url}/api/sites`, { headers: { ...API, Cookie: cookie } })
    const { sites } = (await res.json()) as { sites: { sourceName: string }[] }
    expect(sites.map((x) => x.sourceName).sort()).toEqual(['deck', 'note'])
  })
})

describe('archives from the system tar', () => {
  it('reads what tar -czf writes on this machine, non-ASCII names included', async () => {
    const { readArchive } = await import('../../src/lib/tar')
    const dir = mkdtempSync(join(tmpdir(), 'drop-tar-'))
    mkdirSync(join(dir, 'img'))
    writeFileSync(join(dir, 'index.html'), '<title>t</title>')
    writeFileSync(join(dir, 'img', '日本語の図.html'), 'ja')
    const proc = Bun.spawnSync(['tar', '-C', dir, '-czf', '-', '.'])
    expect(proc.exitCode).toBe(0)
    const files = await readArchive(new Uint8Array(proc.stdout), { files: 10, totalBytes: 1 << 20 })
    const paths = files
      .map((f) => f.path)
      .filter((p) => !p.split('/').some((s) => s.startsWith('.')))
    expect(paths.sort()).toEqual(['img/日本語の図.html', 'index.html'])
  })
})
