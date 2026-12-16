import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../src/backend/workers'
import { readArchive, writeArchive } from '../../src/lib/tar'
import { type McpEnv, mcpContext } from '../../src/mcp'
import { issueTicket, redeemTicket, TICKET_LIFETIME_MS, type Ticket } from '../../src/mcp/tickets'
import { handleTransfer, TRANSFER_LIMITS } from '../../src/mcp/transfer'
import { testBackend, upload } from '../helpers'

// The one-time URLs (src/mcp/tickets.ts, src/mcp/transfer.ts, ADR-022)

const mcpEnv = {
  ...(env as unknown as Env),
  MCP_HOST: 'mcp.test',
  DROP_ORIGIN: 'https://drop.test',
} as McpEnv
const waitUntil = { waitUntil() {} }
const ctx = () => mcpContext(new Request('https://mcp.test/'), mcpEnv, waitUntil, ['read', 'write'])

const tarGz = async (files: Record<string, string | Uint8Array>) => {
  const map = new Map(
    Object.entries(files).map(([p, b]) => [
      p,
      typeof b === 'string' ? new TextEncoder().encode(b) : b,
    ]),
  )
  return new Uint8Array(
    await new Response(
      writeArchive([...map.keys()], async (p) => map.get(p) as Uint8Array),
    ).arrayBuffer(),
  )
}

async function send(
  token: string,
  body: Uint8Array | string,
  headers: Record<string, string> = {},
) {
  const bytes = typeof body === 'string' ? new TextEncoder().encode(body) : body
  return handleTransfer(
    new Request(`https://mcp.test/transfer/${token}`, {
      method: 'POST',
      body: bytes,
      headers: { 'Content-Length': String(bytes.byteLength), ...headers },
    }),
    token,
    ctx(),
  )
}

const ticket = (t: Ticket) => issueTicket(testBackend(), t)
const createTicket = (name: string) => ticket({ kind: 'create', sourceName: name, folderId: null })

describe('tickets', () => {
  it('work once, and only one of two requests at once passes', async () => {
    const token = await createTicket('t-once')
    const results = await Promise.all([
      redeemTicket(testBackend(), token),
      redeemTicket(testBackend(), token),
    ])
    expect(results.filter(Boolean)).toEqual([
      { kind: 'create', sourceName: 't-once', folderId: null },
    ])
    expect(await redeemTicket(testBackend(), token)).toBeNull()
  })

  it('expire', async () => {
    const now = new Date()
    const token = await issueTicket(
      testBackend(),
      { kind: 'download', siteId: 'x', version: 1 },
      now,
    )
    const later = new Date(now.getTime() + TICKET_LIFETIME_MS + 1)
    expect(await redeemTicket(testBackend(), token, later)).toBeNull()
  })

  it('store only a hash of the token', async () => {
    const token = await createTicket('t-hash')
    const rows = await env.DB.prepare('SELECT id_hash FROM transfer_tickets').all<{
      id_hash: string
    }>()
    for (const row of rows.results) {
      expect(row.id_hash).not.toContain(token)
      expect(row.id_hash).toMatch(/^[0-9a-f]{64}$/)
    }
  })
})

describe('sending files', () => {
  it('creates a one-page Site from an HTML body', async () => {
    const res = await send(await createTicket('t-page'), '<title>Page</title>')
    expect(res.status).toBe(201)
    expect(await res.json()).toMatchObject({ name: 't-page', title: 'Page', version: 1 })
  })

  it('creates a Site from a gzipped tar, leaving out hidden files', async () => {
    const body = await tarGz({
      'index.html': '<title>Deck</title><img src="img/a.svg">',
      'img/a.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>',
      '.git/config': 'secret',
      '._index.html': 'apple double',
    })
    const res = await send(await createTicket('t-deck'), body)
    expect(res.status).toBe(201)
    const site = (await res.json()) as { id: string; url: string }
    expect(site.url).toBe(`https://drop.test/p/${site.id}`)
    const files = await ctx().client.getFiles(site.id)
    expect(files.files.map((f) => f.path).sort()).toEqual(['img/a.svg', 'index.html'])
  })

  it('makes a new version only on its base, and keeps the Entry', async () => {
    const created = (await (
      await send(
        await createTicket('t-version'),
        await tarGz({ 'main.html': '<title>v1</title>', 'style.css': 'x' }),
      )
    ).json()) as { id: string }
    const v2 = await send(
      await ticket({ kind: 'upload', siteId: created.id, base: 1 }),
      await tarGz({ 'main.html': '<title>v2</title>', 'style.css': 'y', 'index.html': 'z' }),
    )
    expect(v2.status).toBe(200)
    expect(await v2.json()).toMatchObject({ version: 2, title: 'v2' })
    expect((await ctx().client.getFiles(created.id)).entry).toBe('main.html')

    const stale = await send(await ticket({ kind: 'upload', siteId: created.id, base: 1 }), 'x')
    expect(stale.status).toBe(409)
  })

  it('refuses a request from a web page without using the URL', async () => {
    const token = await createTicket('t-browser')
    expect((await send(token, 'x', { Origin: 'https://evil.example' })).status).toBe(403)
    expect((await send(token, 'x', { 'Sec-Fetch-Site': 'cross-site' })).status).toBe(403)
    expect((await send(token, 'x')).status).toBe(201)
  })

  it('checks the declared size before using the URL', async () => {
    const token = await createTicket('t-size')
    const big = await handleTransfer(
      new Request(`https://mcp.test/transfer/${token}`, {
        method: 'POST',
        body: 'x',
        headers: { 'Content-Length': String(TRANSFER_LIMITS.totalBytes * 2) },
      }),
      token,
      ctx(),
    )
    expect(big.status).toBe(413)
    expect((await send(token, 'x')).status).toBe(201)
  })

  it('refuses a multipart form without using the URL', async () => {
    const token = await createTicket('t-multipart')
    const form = await send(token, '--x\r\n\r\n<title>x</title>\r\n--x--\r\n', {
      'Content-Type': 'multipart/form-data; boundary=x',
    })
    expect(form.status).toBe(415)
    expect(((await form.json()) as { error: string }).error).toMatch(/--data-binary/)
    // curl --data-binary sends this type, and the body is taken as it is
    const res = await send(token, '<title>x</title>', {
      'Content-Type': 'application/x-www-form-urlencoded',
    })
    expect(res.status).toBe(201)
  })

  it('stops an archive that unpacks past the limits', async () => {
    const zeros = new Uint8Array(TRANSFER_LIMITS.totalBytes + 1)
    const body = await tarGz({ 'index.html': '<title>x</title>', 'big.bin': zeros })
    expect(body.byteLength).toBeLessThan(TRANSFER_LIMITS.totalBytes / 10)
    const res = await send(await createTicket('t-bomb'), body)
    expect(res.status).toBe(400)
    expect(((await res.json()) as { error: string }).error).toMatch(/more than/)
  })

  it('answers 404 for a used, unknown or malformed token', async () => {
    const token = await createTicket('t-used')
    expect((await send(token, 'x')).status).toBe(201)
    expect((await send(token, 'x')).status).toBe(404)
    expect((await send('A'.repeat(43), 'x')).status).toBe(404)
    expect((await send('short', 'x')).status).toBe(404)
  })
})

describe('fetching files', () => {
  it('sends every file of a Site with more files than the database allows queries per request', async () => {
    const files = Object.fromEntries(
      Array.from({ length: 60 }, (_, i) => [`p/${i}.txt`, `file ${i}`]),
    )
    const created = (await (
      await send(
        await createTicket('t-many'),
        await tarGz({ 'index.html': '<title>many</title>', ...files }),
      )
    ).json()) as { id: string }
    const token = await ticket({ kind: 'download', siteId: created.id, version: 1 })
    const res = await handleTransfer(
      new Request(`https://mcp.test/transfer/${token}`),
      token,
      ctx(),
    )
    expect(res.status).toBe(200)
    const back = await readArchive(new Uint8Array(await res.arrayBuffer()), TRANSFER_LIMITS)
    expect(back).toHaveLength(61)
  })

  it("sends the ticket's version as a gzipped tar", async () => {
    const site = await upload('<title>Fetch</title>', 'fetch.html')
    const token = await ticket({ kind: 'download', siteId: site.id, version: 1 })
    const get = () =>
      handleTransfer(new Request(`https://mcp.test/transfer/${token}`), token, ctx())
    const res = await get()
    expect(res.status).toBe(200)
    expect(res.headers.get('X-Drop-Version')).toBe('1')
    const files = await readArchive(new Uint8Array(await res.arrayBuffer()), TRANSFER_LIMITS)
    expect(files.map((f) => [f.path, new TextDecoder().decode(f.bytes)])).toEqual([
      ['index.html', '<title>Fetch</title>'],
    ])
    expect((await get()).status).toBe(404)
  })
})
