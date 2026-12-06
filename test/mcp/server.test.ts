import { env } from 'cloudflare:test'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import type { Env } from '../../src/backend/workers'
import worker from '../../src/index'
import { CIMD_COPY_PREFIX, guardKv, type McpEnv, mcpContext } from '../../src/mcp'
import { handleAuthorize } from '../../src/mcp/authorize'
import { redirectAllowed } from '../../src/mcp/redirects'
import { handleMcp, mcpPrincipalScopes } from '../../src/mcp/server'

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
async function rpc(method: string, params: object, scopes = ['read', 'write']) {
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
  it('never get more than read and write', () => {
    expect(mcpPrincipalScopes(['read', 'write', 'publish', 'delete'])).toEqual(['read', 'write'])
    expect(mcpPrincipalScopes(['read'])).toEqual(['read'])
  })

  it('offer no tool that deletes, publishes or shares', async () => {
    const { tools } = (await rpc('tools/list', {})) as { tools: { name: string }[] }
    expect(tools.map((t) => t.name).sort()).toEqual([
      'create_site',
      'download_site',
      'get_site',
      'list_sites',
      'move_site',
      'upload_site',
    ])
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

  it('list Sites and move them between folders', async () => {
    await tool('create_site', { name: 'tool-move', html: '<title>m</title>' })
    const folders = mcpContext(new Request('https://mcp.test/'), mcpEnv, ctx, ['read', 'write'])
    const folder = await folders.client.createFolder('tool-folder')
    const moved = await tool('move_site', { site: 'tool-move', folder: 'tool-folder' })
    expect(moved.structuredContent?.folderId).toBe(folder.id)
    const listed = await tool('list_sites', { folder: 'tool-folder' })
    expect(
      (listed.structuredContent as { sites: { name: string }[] }).sites.map((s) => s.name),
    ).toEqual(['tool-move'])
    const out = await tool('move_site', { site: 'tool-move', folder: 'unfiled' })
    expect(out.structuredContent?.folderId).toBeNull()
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
