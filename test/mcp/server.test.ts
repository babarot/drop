import { env } from 'cloudflare:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../src/backend/workers'
import worker from '../../src/index'
import { runPageText } from '../../src/lib/page-text'
import { CIMD_COPY_PREFIX, guardKv, type McpEnv, mcpContext } from '../../src/mcp'
import { handleAuthorize } from '../../src/mcp/authorize'
import { redirectAllowed } from '../../src/mcp/redirects'
import { handleMcp, mcpPrincipalScopes } from '../../src/mcp/server'
import { testBackend } from '../helpers'

// The MCP host: hosts, OAuth and the tools (src/mcp, ADR-022)

const MCP_HOST = 'mcp.test'
const mcpEnv = {
  ...(env as unknown as Env),
  ENVIRONMENT: 'production',
  MCP_HOST,
  DROP_ORIGIN: 'https://drop.test',
  ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
  ACCESS_AUD: 'admin-aud',
  ACCESS_MCP_AUD: 'mcp-aud',
} as McpEnv
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext

const call = (url: string, init: RequestInit = {}, e: Env = mcpEnv) =>
  worker.fetch(new Request(url, init) as Request<unknown, IncomingRequestCfProperties>, e, ctx)

describe('hosts', () => {
  it('does not serve MCP, OAuth or the one-time URLs on the admin host', async () => {
    for (const path of ['/mcp', '/authorize', '/token', `/transfer/${'A'.repeat(43)}`]) {
      const res = await call(`https://drop.test${path}`, { method: 'POST' })
      expect(res.status, path).not.toBe(200)
      expect(res.headers.get('WWW-Authenticate'), path).toBeNull()
    }
  })

  it('does not serve the admin API, the admin app or delivery on the MCP host', async () => {
    for (const path of ['/api/sites', '/sites', '/p/x', '/llms.txt', '/']) {
      expect((await call(`https://${MCP_HOST}${path}`)).status, path).toBe(404)
    }
  })

  it('asks MCP clients to sign in, and offers no dynamic registration', async () => {
    const res = await call(`https://${MCP_HOST}/mcp`, { method: 'POST' })
    expect(res.status).toBe(401)
    expect(res.headers.get('WWW-Authenticate')).toContain('resource_metadata')
    const meta = await call(`https://${MCP_HOST}/.well-known/oauth-authorization-server`)
    const body = (await meta.json()) as Record<string, unknown>
    expect(body.registration_endpoint).toBeUndefined()
    expect(body.client_id_metadata_document_supported).toBe(true)
  })

  it('refuses /authorize without a person signed in through Access, before touching OAuth state', async () => {
    const before = (await env.OAUTH_KV.list()).keys.length
    const res = await call(
      `https://${MCP_HOST}/authorize?response_type=code&client_id=https://client.example/meta.json`,
    )
    expect(res.status).toBe(401)
    expect((await env.OAUTH_KV.list()).keys.length).toBe(before)
  })

  it('answers the token endpoint only for authorized clients, without client assertions', async () => {
    const token = (body: Record<string, string>, headers: Record<string, string> = {}) =>
      call(`https://${MCP_HOST}/token`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', ...headers },
        body: new URLSearchParams(body),
      })
    const unknown = 'https://unknown.example/meta.json'
    expect((await token({ grant_type: 'authorization_code', client_id: unknown })).status).toBe(401)
    await env.DB.prepare('INSERT INTO mcp_clients (client_id, authorized_at) VALUES (?, ?)')
      .bind('https://known.example/meta.json', new Date().toISOString())
      .run()
    const known = { grant_type: 'authorization_code', client_id: 'https://known.example/meta.json' }
    expect((await token({ ...known, client_assertion: 'x' })).status).toBe(401)
    expect((await token(known, { Authorization: 'Basic eDp5' })).status).toBe(401)
  })

  it('answers 503 on the MCP host while MCP is not fully configured', async () => {
    for (const missing of [{ DROP_ORIGIN: '' }, { ACCESS_MCP_AUD: '' }, { OAUTH_KV: undefined }]) {
      const res = await call(`https://${MCP_HOST}/mcp`, { method: 'POST' }, {
        ...mcpEnv,
        ...missing,
      } as Env)
      expect(res.status, JSON.stringify(missing)).toBe(503)
    }
  })
})

describe('authorize', () => {
  it('needs an Access token with an email for this application', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256')
    const jwk = { ...(await exportJWK(publicKey)), kid: 'k', alg: 'RS256' }
    const keys = () => createLocalJWKSet({ keys: [jwk] })
    const sign = (claims: Record<string, unknown>, audience = 'mcp-aud') =>
      new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'k' })
        .setIssuer('https://team.cloudflareaccess.com')
        .setAudience(audience)
        .setExpirationTime('5m')
        .sign(privateKey)
    // An OAuth helper that fails loudly: none of these requests may reach it
    const oauth = new Proxy(
      {},
      {
        get: () => () => {
          throw new Error('reached the OAuth library')
        },
      },
    ) as never
    const authorize = async (token: string) =>
      handleAuthorize(
        new Request(`https://${MCP_HOST}/authorize`, {
          headers: { 'Cf-Access-Jwt-Assertion': token },
        }),
        { ...mcpEnv, OAUTH_PROVIDER: oauth },
        ctx,
        keys,
      )
    // A service token has no email; the admin app's audience is not this application's
    expect((await authorize(await sign({ common_name: 'svc' }))).status).toBe(401)
    expect((await authorize(await sign({ email: 'o@example.com' }, 'admin-aud'))).status).toBe(401)
    await expect(authorize(await sign({ email: 'o@example.com' }))).rejects.toThrow(
      'reached the OAuth library',
    )
  })
})

describe('guarded KV', () => {
  it('drops deletes of CIMD copies and passes everything else through', async () => {
    const kv = guardKv(env.OAUTH_KV)
    await env.OAUTH_KV.put(`${CIMD_COPY_PREFIX}x`, 'copy')
    await kv.put('grant:x', 'grant')
    await kv.delete(`${CIMD_COPY_PREFIX}x`)
    expect(await env.OAUTH_KV.get(`${CIMD_COPY_PREFIX}x`)).toBe('copy')
    await kv.delete('grant:x')
    expect(await kv.get('grant:x')).toBeNull()
    await env.OAUTH_KV.delete(`${CIMD_COPY_PREFIX}x`)
  })
})

describe('redirect allowlist', () => {
  it("allows loopback addresses only, unless the deployer adds claude.ai's callback", () => {
    expect(redirectAllowed('http://localhost:33418/callback')).toBe(true)
    expect(redirectAllowed('http://127.0.0.1:5000/cb')).toBe(true)
    expect(redirectAllowed('http://[::1]:5000/cb')).toBe(true)
    const claude = 'https://claude.ai/api/mcp/auth_callback'
    expect(redirectAllowed(claude)).toBe(false)
    expect(redirectAllowed(claude, claude)).toBe(true)
    expect(redirectAllowed('https://evil.example/cb', claude)).toBe(false)
    expect(redirectAllowed('http://user@127.0.0.1/cb')).toBe(false)
    expect(redirectAllowed('http://127.0.0.1.evil.example/cb')).toBe(false)
  })
})

// A JSON-RPC call to the MCP endpoint as a signed-in client with these scopes
async function rpc(
  method: string,
  params: object,
  scopes = ['read', 'write', 'publish', 'delete'],
) {
  const req = new Request(`https://${MCP_HOST}/mcp`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const context = mcpContext(req, mcpEnv, ctx, mcpPrincipalScopes(scopes))
  const res = await handleMcp(req, context, { token: 't', scope: scopes })
  const text = await res.text()
  const data = text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? text)
  return JSON.parse(data).result as Record<string, unknown>
}

type ToolResult = {
  isError?: boolean
  structuredContent?: Record<string, unknown>
  content: { text: string }[]
}
const tool = async (name: string, args: object, scopes?: string[]) =>
  (await rpc('tools/call', { name, arguments: args }, scopes)) as unknown as ToolResult

describe('tools', () => {
  it('carry the API scopes the token holds, and nothing else', () => {
    expect(mcpPrincipalScopes(['read', 'write', 'publish', 'delete', 'admin'])).toEqual([
      'read',
      'write',
      'publish',
      'delete',
    ])
    expect(mcpPrincipalScopes(['read', 'write'])).toEqual(['read', 'write'])
  })

  it('tell clients which tools only read and which destroy', async () => {
    const { tools } = (await rpc('tools/list', {})) as {
      tools: { name: string; annotations: { readOnlyHint?: boolean; destructiveHint?: boolean } }[]
    }
    const by = (pred: (a: { readOnlyHint?: boolean; destructiveHint?: boolean }) => boolean) =>
      tools
        .filter((t) => pred(t.annotations))
        .map((t) => t.name)
        .sort()
    expect(by((a) => a.readOnlyHint === true)).toEqual([
      'download_site',
      'get_site',
      'list_folders',
      'list_versions',
      'read_file',
      'search_sites',
    ])
    expect(by((a) => a.destructiveHint === true)).toEqual([
      'delete_folder',
      'delete_site',
      'set_published',
      'share_link',
    ])
    // Every other tool says it is not destructive, rather than leaving the default (true)
    expect(by((a) => a.readOnlyHint !== true && a.destructiveHint === undefined)).toEqual([])
  })

  it('create a Site from HTML and change it only on top of its version', async () => {
    const created = await tool('create_site', { name: 'tool-note', html: '<title>one</title>' })
    expect(created.isError).toBeFalsy()
    const site = created.structuredContent as { id: string; version: number; url: string }
    expect(site).toMatchObject({ version: 1, url: `https://drop.test/p/${site.id}` })

    const v2 = await tool('upload_site', { site: 'tool-note', base: 1, html: '<title>two</title>' })
    expect(v2.structuredContent).toMatchObject({ version: 2, title: 'two' })
    const stale = await tool('upload_site', { site: 'tool-note', base: 1, html: 'x' })
    expect(stale.isError).toBe(true)
    expect(stale.content[0]?.text).toMatch(/newer version/)
    const staleUrl = await tool('upload_site', { site: 'tool-note', base: 1 })
    expect(staleUrl.isError).toBe(true)

    const got = await tool('get_site', { site: site.id })
    expect(got.structuredContent).toMatchObject({
      version: 2,
      entry: 'index.html',
      files: ['index.html'],
    })
  })

  it('return one-time URLs to send and fetch files', async () => {
    const create = await tool('create_site', { name: 'tool-dir' })
    expect(create.structuredContent?.uploadUrl).toMatch(
      /^https:\/\/mcp\.test\/transfer\/[\w-]{43}$/,
    )
    expect(create.content[0]?.text).toContain('tar -C <dir> -czf - .')
    const taken = await tool('create_site', { name: 'tool-note-taken', html: 'x' })
    expect(taken.isError).toBeFalsy()
    expect((await tool('create_site', { name: 'tool-note-taken' })).isError).toBe(true)

    const down = await tool('download_site', { site: 'tool-note-taken' })
    expect(down.structuredContent).toMatchObject({ version: 1 })
    expect(down.structuredContent?.downloadUrl).toMatch(/^https:\/\/mcp\.test\/transfer\//)
  })

  it('search Sites a page at a time and move them between folders together', async () => {
    const a = await tool('create_site', { name: 'tool-move-a', html: '<title>m</title>' })
    await tool('create_site', { name: 'tool-move-b', html: '<title>m</title>' })
    const folder = await tool('create_folder', { name: 'tool-folder' })
    expect(folder.structuredContent).toMatchObject({ name: 'tool-folder', sites: 0 })
    const id = (a.structuredContent as { id: string }).id
    // More ids than D1 binds per statement, all in one request
    const many = Array.from({ length: 98 }, () => crypto.randomUUID())
    const moved = await tool('move_sites', {
      sites: [id, 'tool-move-b', ...many],
      folder: 'tool-folder',
    })
    expect((moved.structuredContent as { missing: string[] }).missing).toHaveLength(98)
    const movedAgain = await tool('move_sites', {
      sites: [id, 'tool-move-b', 'tool-move-a', 'no-such-site'],
      folder: 'tool-folder',
    })
    expect(movedAgain.structuredContent).toMatchObject({ missing: ['no-such-site'] })
    expect((movedAgain.structuredContent as { moved: string[] }).moved).toHaveLength(2)

    const page = await tool('search_sites', { folder: 'tool-folder', limit: 1 })
    expect(page.structuredContent).toMatchObject({ total: 2, offset: 0 })
    const sites = (page.structuredContent as { sites: Record<string, unknown>[] }).sites
    expect(sites).toHaveLength(1)
    expect(Object.keys(sites[0] ?? {}).sort()).toEqual([
      'folder',
      'id',
      'name',
      'published',
      'title',
      'updated',
      'version',
    ])
    expect(sites[0]?.folder).toBe('tool-folder')

    await tool('create_folder', { name: 'tool-first' })
    const first = await tool('update_folder', { folder: 'tool-first', position: 0 })
    expect(first.structuredContent).toMatchObject({ name: 'tool-first' })
    const listed = await tool('list_folders', {})
    const names = (listed.structuredContent as { folders: { name: string }[] }).folders.map(
      (f) => f.name,
    )
    expect(names.slice(0, 2)).toEqual(['tool-first', 'tool-folder'])

    const api = mcpContext(new Request('https://mcp.test/'), mcpEnv, ctx, ['read', 'write']).client
    await expect(api.setFolderOrder([])).rejects.toThrow(/every folder once/)

    const renamed = await tool('update_folder', { folder: 'tool-folder', name: 'tool-folder-2' })
    expect(renamed.structuredContent).toMatchObject({ name: 'tool-folder-2', sites: 2 })
    expect((await tool('delete_folder', { folder: 'tool-folder-2' })).isError).toBeFalsy()
    const unfiled = await tool('get_site', { site: 'tool-move-b' })
    expect(unfiled.structuredContent?.folder).toBeNull()
  })

  it('read files, delete them and restore versions', async () => {
    await tool('create_site', { name: 'tool-files', html: '<title>f1</title>' })
    const read = await tool('read_file', { site: 'tool-files', path: 'index.html' })
    expect(read.content[0]?.text).toBe('<title>f1</title>')
    await tool('upload_site', { site: 'tool-files', base: 1, html: '<title>f2</title>' })
    const old = await tool('read_file', { site: 'tool-files', path: 'index.html', version: 1 })
    expect(old.content[0]?.text).toBe('<title>f1</title>')
    const entryGone = await tool('delete_files', {
      site: 'tool-files',
      base: 2,
      paths: ['index.html'],
    })
    expect(entryGone.isError).toBe(true)

    const restored = await tool('restore_version', { site: 'tool-files', version: 1 })
    expect(restored.structuredContent).toMatchObject({ version: 3, title: 'f1' })
    const versions = await tool('list_versions', { site: 'tool-files' })
    expect((versions.structuredContent as { versions: unknown[] }).versions).toHaveLength(3)
  })

  it('take drop URLs, never Source names that look like them', async () => {
    const made = await tool('create_site', {
      name: 'tool-url',
      html: '<html><head><title>Doc</title><style>p{}</style></head><body><h1>Top</h1><ul><li>a<li>b</ul></body></html>',
    })
    const { id, url } = made.structuredContent as { id: string; url: string }
    expect(url).toBe(`https://drop.test/p/${id}`)
    await tool('upload_site', { site: url, base: 1, html: '<title>v2</title><p>second</p>' })
    await tool('upload_site', { site: id, base: 2, html: '<title>v3</title><p>third</p>' })

    // The main page by default, the file of a file URL, the version of a history URL
    const source = await tool('read_file', { site: `${url}?token=dropped` })
    expect(source.content[0]?.text).toBe('<title>v3</title><p>third</p>')
    const history = `${url}/h/any-token/1/index.html`
    const old = await tool('read_file', { site: history, as: 'text' })
    expect(old.structuredContent).toMatchObject({ version: 1, as: 'text' })
    expect(old.content[0]?.text).toBe('Title: Doc\n\n# Top\n\n- a\n- b')
    const given = await tool('read_file', { site: history, version: 2, as: 'text' })
    expect(given.content[0]?.text).toBe('Title: v2\n\nsecond')
    expect((await tool('read_file', { site: `${url}/f/missing.html` })).isError).toBe(true)

    // download_site and restore_version take the history URL's version too
    const down = await tool('download_site', { site: history })
    expect(down.structuredContent).toMatchObject({ version: 1, current: false })
    expect(down.content[0]?.text).not.toContain('as base')
    const restored = await tool('restore_version', { site: `${url}/h/t/2/` })
    expect(restored.structuredContent).toMatchObject({ version: 4, title: 'v2' })

    const moved = await tool('move_sites', { sites: [url], folder: 'unfiled' })
    expect(moved.structuredContent).toMatchObject({ moved: [id], missing: [] })

    for (const ref of [`https://other.test/p/${id}`, 'https://drop.test/sites', `${url}/x`]) {
      const res = await tool('get_site', { site: ref })
      expect(res.isError, ref).toBe(true)
    }
    // A name that looks like another Site's URL cannot exist, so a URL never means two Sites
    for (const name of [url, ` HTTP://drop.test/p/${id}`]) {
      expect((await tool('create_site', { name, html: 'x' })).isError, name).toBe(true)
      expect((await tool('create_site', { name })).isError, name).toBe(true)
    }
  })

  it('find Sites by the text of their pages, and say when the index is behind', async () => {
    await tool('create_site', {
      name: 'tool-findme',
      html: '<title>t</title><p>綿密な調査の結果</p>',
    })
    const before = await tool('search_sites', { query: '調査の結果' })
    expect(before.structuredContent?.indexing).toBeGreaterThan(0)
    expect(before.content[0]?.text).toContain('not in the page text index yet')
    // Run the scheduled task until it has nothing left to do
    for (let i = 0; i < 50; i++) {
      const run = await runPageText(testBackend())
      if (run.listed + run.indexed + run.skipped + run.failed === 0) break
    }
    const found = await tool('search_sites', { query: '調査の結果' })
    const sites = (found.structuredContent as { sites: Record<string, unknown>[] }).sites
    expect(sites.map((s) => s.name)).toEqual(['tool-findme'])
    expect(sites[0]?.match).toMatchObject({ path: 'index.html' })
  })

  it('read an HTML page as text, and say when scripts build it', async () => {
    const script = `<script>${'document.body.append(1);'.repeat(200)}</script>`
    await tool('create_site', { name: 'tool-mock', html: `<div id="app"></div>${script}` })
    const mock = await tool('read_file', { site: 'tool-mock', as: 'text' })
    expect(mock.structuredContent?.note).toMatch(/of script dropped/)
    const css = `<style>${'p{color:red}'.repeat(1000)}</style><p>short report</p>`
    await tool('create_site', { name: 'tool-report', html: css })
    const report = await tool('read_file', { site: 'tool-report', as: 'text' })
    expect(report.structuredContent?.note).toBeUndefined()
    expect(report.content[0]?.text).toBe('short report')
  })

  it('publish, share and delete Sites', async () => {
    await tool('create_site', { name: 'tool-public', html: '<title>p</title>' })
    const link = await tool('share_link', { site: 'tool-public' })
    expect((link.structuredContent as { url: string }).url).toMatch(
      /^https:\/\/drop\.test\/p\/[0-9a-f-]{36}\?token=/,
    )
    const pub = await tool('set_published', { site: 'tool-public', published: true })
    expect(pub.structuredContent).toMatchObject({ published: true })
    expect((await tool('search_sites', { published: true })).structuredContent).toMatchObject({
      total: 1,
    })
    expect((await tool('delete_site', { site: 'tool-public' })).isError).toBeFalsy()
    expect((await tool('get_site', { site: 'tool-public' })).isError).toBe(true)
  })

  it('ask a connection approved before every scope was offered to reconnect', async () => {
    await tool('create_site', { name: 'tool-old', html: '<title>o</title>' })
    const res = await tool('delete_site', { site: 'tool-old' }, ['read', 'write'])
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toMatch(/delete scope.*reconnect/)
  })

  it('are refused by the API what the token does not allow', async () => {
    const res = await tool('create_site', { name: 'tool-read-only', html: 'x' }, ['read'])
    expect(res.isError).toBe(true)
    expect(res.content[0]?.text).toMatch(/write/)
  })

  it('give no upload URL to a token without write', async () => {
    const created = await tool('create_site', { name: 'tool-scoped', html: '<title>s</title>' })
    expect(created.isError).toBeFalsy()
    for (const [name, args] of [
      ['create_site', { name: 'tool-scoped-new' }],
      ['upload_site', { site: 'tool-scoped', base: 1 }],
    ] as const) {
      const res = await tool(name, args, ['read'])
      expect(res.isError, name).toBe(true)
      expect(res.structuredContent?.uploadUrl, name).toBeUndefined()
    }
    expect((await tool('download_site', { site: 'tool-scoped' }, ['read'])).isError).toBeFalsy()
  })
})
