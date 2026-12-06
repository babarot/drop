// Checks drop mcp (cli/mcp.ts) as an agent sees it: the CLI run as a child process, spoken to in
// JSON-RPC over stdio, against a drop serve. Runs only in the Bun project

import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { clientTokenPath } from '../../cli/config'
import { type LocalServer, startServer } from '../../cli/serve'
import { matchCode } from '../../shared/api'

let server: LocalServer | null = null
let child: ReturnType<typeof Bun.spawn> | null = null
afterEach(() => {
  child?.kill()
  child = null
  server?.stop()
  server = null
})

const tmp = (prefix: string) => mkdtempSync(join(tmpdir(), prefix))

type Reply = { id: number; result?: Record<string, unknown>; error?: unknown }

// The MCP server of the CLI, logged in with drop serve's client token
async function connect(opts: { loggedIn?: boolean } = {}) {
  const dataDir = tmp('drop-mcp-data-')
  server = startServer({ dataDir, port: 0 })
  const token = readFileSync(clientTokenPath(dataDir), 'utf8').trim()
  const proc = Bun.spawn(['bun', 'cli/main.ts', 'mcp'], {
    stdin: 'pipe',
    stdout: 'pipe',
    stderr: 'inherit',
    env: {
      ...process.env,
      DROP_URL: server.url,
      DROP_TOKEN: opts.loggedIn === false ? '' : token,
      DROP_CONFIG_DIR: tmp('drop-mcp-config-'),
      // No open or xdg-open on PATH, so the login never opens a real browser
      PATH: dirname(process.execPath),
    },
  })
  child = proc
  const waiting = new Map<number, (r: Reply) => void>()
  void (async () => {
    let buf = ''
    for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
      buf += new TextDecoder().decode(chunk)
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const msg = JSON.parse(buf.slice(0, i)) as Reply
        buf = buf.slice(i + 1)
        waiting.get(msg.id)?.(msg)
      }
    }
  })()
  let next = 1
  const send = (msg: object) => {
    proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...msg })}\n`)
    proc.stdin.flush()
  }
  const request = (method: string, params: object = {}) =>
    new Promise<Reply>((resolve) => {
      const id = next++
      waiting.set(id, resolve)
      send({ id, method, params })
    })
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'test', version: '1' },
  })
  send({ method: 'notifications/initialized' })

  type ToolResult = {
    structuredContent?: Record<string, unknown>
    isError?: boolean
    content: { text: string }[]
  }
  const call = async (name: string, args: object) =>
    (await request('tools/call', { name, arguments: args })).result as unknown as ToolResult
  return { proc, request, call, s: server }
}

describe('drop mcp', () => {
  it('offers the site tools, and none that deletes or makes a Site public', async () => {
    const { request } = await connect()
    const listed = (await request('tools/list')).result as { tools: { name: string }[] }
    const tools = listed.tools.map((t) => t.name)
    expect(tools.sort()).toEqual([
      'create_site',
      'download_site',
      'get_site',
      'list_sites',
      'move_site',
      'share_site',
      'upload_site',
    ])
  })

  it('creates a Site from HTML text and changes it only on top of its version', async () => {
    const { call } = await connect()
    const created = await call('create_site', { html: '<title>one</title>', name: 'note' })
    expect(created.isError).toBeFalsy()
    const site = created.structuredContent as { id: string; version: number; url: string }
    expect(site.version).toBe(1)
    expect(site.url).toContain(`/p/${site.id}`)

    const updated = await call('upload_site', { site: 'note', html: '<title>two</title>', base: 1 })
    expect(updated.structuredContent?.version).toBe(2)
    // A change made on version 1 is refused now, and the agent is told so
    const stale = await call('upload_site', { site: 'note', html: '<title>x</title>', base: 1 })
    expect(stale.isError).toBe(true)

    const got = await call('get_site', { site: site.id })
    expect(got.structuredContent).toMatchObject({ title: 'two', version: 2, files: ['index.html'] })
  })

  it('downloads a Site into a directory and uploads it back', async () => {
    const { call } = await connect()
    const src = join(tmp('drop-mcp-src-'), 'site')
    mkdirSync(src)
    writeFileSync(join(src, 'index.html'), '<title>dir</title>')
    const created = (await call('create_site', { path: src })).structuredContent as { id: string }

    const dir = join(tmp('drop-mcp-dl-'), 'copy')
    const got = await call('download_site', { site: created.id, dir })
    expect(got.structuredContent).toMatchObject({ version: 1, files: ['index.html'] })
    writeFileSync(join(dir, 'index.html'), '<title>dir v2</title>')
    const up = await call('upload_site', { path: dir, base: 1 })
    expect(up.structuredContent).toMatchObject({ title: 'dir v2', version: 2 })
  })

  it('logs in from the browser with read and write when it has no token', async () => {
    const { call, s } = await connect({ loggedIn: false })
    const first = await call('list_sites', {})
    expect(first.isError).toBe(true)
    const text = first.content[0]?.text ?? ''
    const page = new URL((text.match(/open (\S+) and approve/) as RegExpMatchArray)[1] as string)
    expect(page.searchParams.get('scopes')).toBe('read,write')
    expect(text).toContain(matchCode(page.searchParams.get('challenge') as string))

    // The user, signed in to the admin app, approves
    const signIn = await fetch(`${s.url}/login?code=${s.auth.issueLoginCode()}`, {
      redirect: 'manual',
    })
    const cookie = (signIn.headers.get('Set-Cookie') ?? '').split(';')[0] as string
    const res = await fetch(`${s.url}/api/auth/approve`, {
      method: 'POST',
      headers: { 'X-Drop-Request': '1', Cookie: cookie, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        challenge: page.searchParams.get('challenge'),
        port: Number(page.searchParams.get('port')),
        name: page.searchParams.get('name'),
        scopes: ['read', 'write'],
      }),
    })
    await fetch(((await res.json()) as { redirect: string }).redirect)

    // The token arrives on its own; the next call goes through
    let again = await call('list_sites', {})
    for (let i = 0; again.isError && i < 20; i++) {
      await Bun.sleep(50)
      again = await call('list_sites', {})
    }
    expect(again.structuredContent).toEqual({ sites: [] })
  })

  it('ends when the client closes stdin', async () => {
    const { proc } = await connect()
    proc.stdin.end()
    expect(await proc.exited).toBe(0)
  })
})
