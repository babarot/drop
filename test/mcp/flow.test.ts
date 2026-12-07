import { env } from 'cloudflare:test'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { Env } from '../../src/backend/workers'
import worker from '../../src/index'
import { writeArchive } from '../../src/lib/tar'

// An MCP client connecting the way Claude Code does, through the real Worker: its metadata document
// (CIMD), the consent page, the code and the token, a tool call, and a one-time URL. Local
// development has no Access in front of /authorize, which lets the test reach the consent page

const MCP = 'https://mcp.test'
const CLIENT_ID = 'https://client.example/meta.json'
const REDIRECT = 'http://127.0.0.1:9999/callback'

const devEnv = {
  ...(env as unknown as Env),
  ENVIRONMENT: 'development',
  MCP_HOST: 'mcp.test',
  DROP_ORIGIN: 'https://drop.test',
} as Env
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext

const call = (url: string, init: RequestInit = {}) =>
  worker.fetch(new Request(url, init) as Request<unknown, IncomingRequestCfProperties>, devEnv, ctx)

// The client's metadata document, served in place of the network
function serveClientMetadata(redirectUris: string[]) {
  const realFetch = globalThis.fetch
  vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
    const url = input instanceof Request ? input.url : String(input)
    if (url !== CLIENT_ID) return realFetch(input, init)
    return Response.json({
      client_id: CLIENT_ID,
      client_name: 'Test client',
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
    })
  })
}

afterEach(() => {
  vi.restoreAllMocks()
})

const base64url = (bytes: Uint8Array) =>
  btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')

async function pkce() {
  const verifier = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))
  return { verifier, challenge: base64url(new Uint8Array(digest)) }
}

const authorizeUrl = (challenge: string, redirect = REDIRECT) =>
  `${MCP}/authorize?${new URLSearchParams({
    response_type: 'code',
    client_id: CLIENT_ID,
    redirect_uri: redirect,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    scope: 'read write',
    state: 'xyz',
    resource: `${MCP}/mcp`,
  })}`

describe('connecting an MCP client', () => {
  it('signs in through the consent page, calls a tool and sends files to the URL it returns', async () => {
    serveClientMetadata([REDIRECT])
    const { verifier, challenge } = await pkce()

    const consent = await call(authorizeUrl(challenge))
    expect(consent.status).toBe(200)
    // form-action would also block the redirect to the client's loopback address after Allow
    expect(consent.headers.get('Content-Security-Policy')).not.toContain('form-action')
    const html = await consent.text()
    expect(html).toContain('Allow Test client to use drop?')
    expect(html).toContain('read every Site, private ones included')
    expect(html).toContain('cannot be undone')
    const handle = html.match(/name="handle" value="([^"]+)"/)?.[1] as string
    const cookie = (consent.headers.get('Set-Cookie') ?? '').split(';')[0] as string

    const approved = await call(`${MCP}/authorize`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Cookie: cookie,
        Origin: MCP,
      },
      body: new URLSearchParams({ handle, decision: 'approve' }),
      redirect: 'manual',
    })
    expect(approved.status).toBe(302)
    const back = new URL(approved.headers.get('Location') as string)
    expect(`${back.origin}${back.pathname}`).toBe(REDIRECT)
    expect(back.searchParams.get('state')).toBe('xyz')

    const tokenRes = await call(`${MCP}/token`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'authorization_code',
        code: back.searchParams.get('code') as string,
        redirect_uri: REDIRECT,
        client_id: CLIENT_ID,
        code_verifier: verifier,
      }),
    })
    expect(tokenRes.status).toBe(200)
    const token = (await tokenRes.json()) as { access_token: string; scope: string }
    expect(token.scope.split(' ').sort()).toEqual(['delete', 'publish', 'read', 'write'])

    const rpc = await call(`${MCP}/mcp`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token.access_token}`,
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'create_site', arguments: { name: 'flow-site' } },
      }),
    })
    expect(rpc.status).toBe(200)
    const text = await rpc.text()
    const result = JSON.parse(
      text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? ''),
    ).result as { structuredContent: { uploadUrl: string } }
    const uploadUrl = result.structuredContent.uploadUrl

    const body = new Uint8Array(
      await new Response(
        writeArchive(['index.html'], async () => new TextEncoder().encode('<title>Flow</title>')),
      ).arrayBuffer(),
    )
    const sent = await call(uploadUrl, {
      method: 'POST',
      body,
      headers: { 'Content-Length': String(body.byteLength) },
    })
    expect(sent.status).toBe(201)
    expect(await sent.json()).toMatchObject({ name: 'flow-site', title: 'Flow', version: 1 })
  })

  it('sends a plain-http request to https instead of failing', async () => {
    for (const path of ['/', '/mcp']) {
      const res = await call(`http://mcp.test${path}`, { redirect: 'manual' })
      expect(res.status, path).toBe(308)
      expect(res.headers.get('Location')).toBe(`https://mcp.test${path}`)
    }
  })

  it("refuses a client whose redirect is not on the server's list", async () => {
    const claude = 'https://claude.ai/api/mcp/auth_callback'
    serveClientMetadata([claude])
    const res = await call(authorizeUrl((await pkce()).challenge, claude))
    expect(res.status).toBe(400)
    expect(await res.text()).toContain('not allowed')
  })
})
