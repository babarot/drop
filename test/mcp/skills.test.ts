import { env } from 'cloudflare:test'
import { describe, expect, it } from 'vitest'
import themingGuide from '../../docs/theming.md'
import type { Env } from '../../src/backend/workers'
import { type McpEnv, mcpContext } from '../../src/mcp'
import { handleMcp, mcpPrincipalScopes } from '../../src/mcp/server'
import { buildSkillCatalog, cachedCatalog, SKILL_FILES, skillCatalog } from '../../src/mcp/skills'

// The skills the MCP server serves beside its tools (src/mcp/skills.ts, ADR-024)

const MCP_HOST = 'mcp.test'
const mcpEnv = {
  ...(env as unknown as Env),
  ENVIRONMENT: 'production',
  MCP_HOST,
  DROP_ORIGIN: 'https://drop.test',
} as McpEnv
const ctx = {
  waitUntil() {},
  passThroughOnException() {},
  props: {},
} as unknown as ExecutionContext
const SCOPES = ['read', 'write', 'publish', 'delete']

type Body = { method: string; params?: Record<string, unknown> }

// A request as a client on MCP revision 2026-07-28 sends it, or as a 2025-era client (legacy)
function request(body: Body, legacy = false): Request {
  const params = legacy
    ? (body.params ?? {})
    : {
        ...body.params,
        _meta: {
          'io.modelcontextprotocol/protocolVersion': '2026-07-28',
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'test', version: '1' },
        },
      }
  const uri = body.params?.uri
  return new Request(`https://${MCP_HOST}/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(legacy
        ? {}
        : {
            'MCP-Protocol-Version': '2026-07-28',
            'Mcp-Method': body.method,
            ...(typeof uri === 'string' ? { 'Mcp-Name': uri } : {}),
          }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: body.method, params }),
  })
}

async function rpc(body: Body, opts: { legacy?: boolean; skills?: Promise<never | null> } = {}) {
  const req = request(body, opts.legacy)
  const context = mcpContext(req, mcpEnv, ctx, mcpPrincipalScopes(SCOPES))
  const res = await handleMcp(req, context, { token: 't', scope: SCOPES }, opts.skills)
  const text = await res.text()
  const data = text.startsWith('{') ? text : (text.match(/^data: (.*)$/m)?.[1] ?? text)
  const parsed = JSON.parse(data) as { result?: Record<string, unknown>; error?: unknown }
  if (!parsed.result) throw new Error(`no result: ${text}`)
  return parsed.result
}

const skillNames = Object.keys(SKILL_FILES)
  .filter((p) => p.endsWith('/SKILL.md'))
  .map((p) => p.split('/')[0])
  .sort()

describe('skills', () => {
  it('pass every rule of the skills extension', async () => {
    const catalog = await buildSkillCatalog(SKILL_FILES, true)
    expect(catalog.entries.map((s) => s.frontmatter.name).sort()).toEqual(skillNames)
  })

  it('name only tools that exist', async () => {
    const { tools } = (await rpc({ method: 'tools/list' }, { legacy: true })) as {
      tools: { name: string }[]
    }
    const exist = new Set(tools.map((t) => t.name))
    for (const [path, text] of Object.entries(SKILL_FILES)) {
      if (!path.endsWith('/SKILL.md')) continue
      for (const [, name] of text.matchAll(/`([a-z]+(?:_[a-z]+)+)`/g)) {
        expect(exist.has(name as string), `${path} names ${name}`).toBe(true)
      }
    }
  })

  it('name only skills that exist', () => {
    for (const [path, text] of Object.entries(SKILL_FILES)) {
      for (const [, name] of text.matchAll(/the ([a-z]+(?:-[a-z]+)*) skill/g)) {
        expect(skillNames, `${path} names the ${name} skill`).toContain(name)
      }
    }
  })

  // The limits Claude Code sets for skills it scans (a connector added on claude.ai)
  it('stay within what Claude Code loads', () => {
    const size = (s: string) => new TextEncoder().encode(s).byteLength
    for (const name of skillNames) {
      const files = Object.entries(SKILL_FILES).filter(([p]) => p.startsWith(`${name}/`))
      for (const [path, text] of files) expect(size(text), path).toBeLessThan(100 * 1024)
      expect(files.reduce((n, [, t]) => n + size(t), 0)).toBeLessThan(400 * 1024)
    }
  })

  it('are served to clients on MCP 2026-07-28', async () => {
    const discover = (await rpc({ method: 'server/discover' })) as {
      capabilities: { extensions?: Record<string, unknown> }
    }
    expect(discover.capabilities.extensions).toHaveProperty(['io.modelcontextprotocol/skills'])

    const list = (await rpc({ method: 'skills/list' })) as {
      skills: { uri: string }[]
      cacheScope: string
    }
    expect(list.skills.map((s) => s.uri).sort()).toEqual(
      skillNames.map((n) => `skill://${n}/SKILL.md`),
    )
    expect(list.cacheScope).toBe('public')

    const read = async (uri: string) =>
      (
        (await rpc({ method: 'resources/read', params: { uri } })) as {
          contents: { text: string }[]
        }
      ).contents[0]?.text
    expect(await read('skill://share/SKILL.md')).toBe(SKILL_FILES['share/SKILL.md'])
    // The theme reference is docs/theming.md itself, not a copy
    expect(await read('skill://write-page/references/theme.md')).toBe(themingGuide)
  })

  it('leave 2025-era clients their tools and the HTML conventions', async () => {
    const { tools } = (await rpc({ method: 'tools/list' }, { legacy: true })) as {
      tools: unknown[]
    }
    expect(tools.length).toBeGreaterThan(0)
    const { resources } = (await rpc({ method: 'resources/list' }, { legacy: true })) as {
      resources: { uri: string }[]
    }
    // The skills' files are listed too, which is harmless
    expect(resources.map((r) => r.uri)).toContain('drop://llms.txt')
  })

  it('never take the tools down with them', async () => {
    const broken = cachedCatalog(() => Promise.reject(new Error('broken')))
    const catalog = await broken()
    expect(catalog).toBeNull()
    const discover = (await rpc(
      { method: 'server/discover' },
      { skills: Promise.resolve(catalog) as Promise<null> },
    )) as { capabilities: { extensions?: Record<string, unknown> } }
    expect(discover.capabilities.extensions ?? {}).not.toHaveProperty([
      'io.modelcontextprotocol/skills',
    ])
    const { tools } = (await rpc(
      { method: 'tools/list' },
      { skills: Promise.resolve(catalog) as Promise<null> },
    )) as { tools: unknown[] }
    expect(tools.length).toBeGreaterThan(0)
    // The real catalog builds, so production serves its skills
    expect(await skillCatalog()).not.toBeNull()
  })

  it('refuse a skill whose name is not its folder, when strict', async () => {
    await expect(
      buildSkillCatalog({ 'one/SKILL.md': '---\nname: two\ndescription: x\n---\n' }, true),
    ).rejects.toThrow()
  })
})
