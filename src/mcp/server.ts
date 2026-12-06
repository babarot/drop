// The MCP endpoint (ADR-022). Stateless: a server is built per request. Every tool calls the admin
// API in this process as the OAuth client, with the scopes of its token (never more than read and
// write), so the API's own checks decide what it may do. There is no tool that deletes, publishes,
// makes private or issues a share link. Files never travel through MCP: a tool returns a one-time
// URL and the client sends or fetches them with an ordinary HTTP request.

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import * as z from 'zod'
import themingGuide from '../../docs/theming.md'
import { SCOPES, type Scope, type SiteMeta } from '../../shared/api'
import { ApiError, type Client, StaleBaseError } from '../../shared/client'
import { issueTicket, TICKET_LIFETIME_MS } from './tickets'
import { TRANSFER_LIMITS, type TransferContext } from './transfer'

export type McpAuth = { token: string; clientId?: string; scope: string[] }

// The scopes an MCP client's requests carry: those its token holds, and only read and write
export function mcpPrincipalScopes(granted: string[]): Scope[] {
  return SCOPES.filter((s) => (s === 'read' || s === 'write') && granted.includes(s))
}

type Result = {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

const ok = (value: Record<string, unknown>, text?: string): Result => ({
  content: [{ type: 'text', text: text ?? JSON.stringify(value, null, 2) }],
  structuredContent: value,
})

const fail = (message: string): Result => ({
  content: [{ type: 'text', text: message }],
  isError: true,
})

const SITE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const minutes = TICKET_LIFETIME_MS / 60000
const limits = `at most ${TRANSFER_LIMITS.files} files and ${TRANSFER_LIMITS.totalBytes / 1024 / 1024} MB in all`

export interface McpContext extends TransferContext {
  // The MCP host's origin, for the one-time URLs
  origin: string
  // The scopes of the client's token (mcpPrincipalScopes). A one-time URL runs on its own, so a tool
  // issues one only for what these allow
  scopes: Scope[]
}

export function createServer(ctx: McpContext): McpServer {
  const { client } = ctx

  // A Site named by its id or its Source name. The API takes ids only; names are looked up here
  const resolveSite = async (ref: string): Promise<SiteMeta> => {
    if (SITE_ID_RE.test(ref)) return client.getSite(ref)
    const site = (await client.findSitesBySourceName(ref))[0]
    if (!site) throw new ApiError(`no site named ${ref}`, 404)
    return site
  }
  const resolveFolder = async (ref: string | undefined): Promise<string | null> => {
    if (ref === undefined || ref === '' || ref === 'unfiled') return null
    const { folders } = await client.listFolders()
    const folder = folders.find((f) => f.id === ref) ?? folders.find((f) => f.name === ref)
    if (!folder) throw new ApiError(`no folder named ${ref}`, 404)
    return folder.id
  }
  const describe = (site: SiteMeta) => ({
    id: site.id,
    name: site.sourceName,
    title: site.title,
    version: site.version,
    published: site.published,
    folderId: site.folderId,
    updatedAt: site.updatedAt,
    url: ctx.siteUrl(site.id),
  })
  const transferUrl = (token: string) => `${ctx.origin}/transfer/${token}`
  const lacksWrite = () =>
    ctx.scopes.includes('write') ? null : fail('this connection lacks the write scope')

  // A refused request is told to the client as a tool error, so it can act on the message
  const run = async (work: () => Promise<Result>): Promise<Result> => {
    try {
      return await work()
    } catch (e) {
      if (e instanceof StaleBaseError) {
        return fail(
          'The Site has a newer version than base. Get or download it again, redo the change on top of it, and send it with the new version as base.',
        )
      }
      if (e instanceof ApiError) return fail(e.message)
      throw e
    }
  }

  const sendInstructions = (url: string) =>
    [
      `Send the files to this URL with one HTTP POST (it works once and expires in ${minutes} minutes): ${url}`,
      `A directory, as a gzipped tar of its contents (${limits}):`,
      `  tar -C <dir> -czf - . | curl -fsS --data-binary @- '${url}'`,
      'One HTML file:',
      `  curl -fsS --data-binary @<file.html> '${url}'`,
      'The JSON response has the Site with its url and version. If it fails, call this tool again for a new URL.',
    ].join('\n')

  const server = new McpServer(
    { name: 'drop', version: '1.0.0' },
    {
      instructions: [
        'drop keeps HTML pages as Sites with versions, private until the user publishes or shares them.',
        'Before writing HTML for drop, read the conventions in the resource drop://llms.txt.',
        'To change a Site, get or download it first and pass its version as base to upload_site; if a newer version was saved meanwhile, the change is refused and you should get the Site again.',
        'You cannot delete Sites, make them public or private, or issue share links; ask the user to do that in the admin app.',
      ].join(' '),
    },
  )

  server.registerResource(
    'conventions',
    'drop://llms.txt',
    {
      title: 'How to write HTML for drop',
      description: 'The conventions uploaded HTML should follow',
      mimeType: 'text/plain',
    },
    async (uri) => ({ contents: [{ uri: uri.href, mimeType: 'text/plain', text: themingGuide }] }),
  )

  server.registerTool(
    'create_site',
    {
      title: 'Create a Site',
      description:
        'Create a new Site. Pass html for a one-page Site written here; without html, this returns a one-time URL to send a local HTML file or directory to. Follow the conventions in drop://llms.txt. The Site is private.',
      inputSchema: z.object({
        name: z.string().min(1).describe("The Site's source name, unique across Sites"),
        html: z.string().optional().describe('The HTML of a one-page Site'),
        folder: z.string().optional().describe('A folder name or id to put the Site in'),
      }),
    },
    async ({ name, html, folder }) =>
      run(async () => {
        const folderId = await resolveFolder(folder)
        if (html !== undefined) {
          const site = await client.createSite(new File([html], 'index.html'), {
            sourceName: name,
            ...(folderId ? { folderId } : {}),
          })
          return ok(describe(site))
        }
        const denied = lacksWrite()
        if (denied) return denied
        if ((await client.findSitesBySourceName(name)).length > 0) {
          return fail(`a site named ${name} already exists; use upload_site to change it`)
        }
        const token = await issueTicket(ctx.backend, { kind: 'create', sourceName: name, folderId })
        const url = transferUrl(token)
        return ok({ uploadUrl: url, expiresInMinutes: minutes }, sendInstructions(url))
      }),
  )

  server.registerTool(
    'upload_site',
    {
      title: 'Send a new version of a Site',
      description:
        "Make a new version of an existing Site, on top of base: the version you started from (from get_site or download_site). Pass html to replace the Site's main page and keep its other files; without html, this returns a one-time URL to send a local HTML file (the main page) or a directory (all of the Site's files) to.",
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        base: z.number().int().min(1).describe('The version this change was made on'),
        html: z.string().optional().describe('The new HTML of the main page'),
      }),
    },
    async ({ site: ref, base, html }) =>
      run(async () => {
        const site = await resolveSite(ref)
        if (html !== undefined) {
          return ok(
            describe(await client.replaceEntry(site.id, new File([html], 'index.html'), base)),
          )
        }
        const denied = lacksWrite()
        if (denied) return denied
        if (site.version !== base) throw new StaleBaseError('stale base', 409)
        const token = await issueTicket(ctx.backend, { kind: 'upload', siteId: site.id, base })
        const url = transferUrl(token)
        return ok({ uploadUrl: url, expiresInMinutes: minutes }, sendInstructions(url))
      }),
  )

  server.registerTool(
    'get_site',
    {
      title: 'Show a Site',
      description: 'A Site with its url, current version and the paths of its files',
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const files = await client.getFiles(site.id)
        return ok({
          ...describe(site),
          version: files.version,
          entry: files.entry,
          files: files.files.map((f) => f.path),
        })
      }),
  )

  server.registerTool(
    'list_sites',
    {
      title: 'List Sites',
      description: 'Sites, newest first, optionally in one folder or matching a query',
      inputSchema: z.object({
        folder: z.string().optional().describe('A folder name or id, or "unfiled"'),
        query: z.string().optional().describe('Words to match in the title or source name'),
      }),
    },
    async ({ folder, query }) =>
      run(async () => {
        const folderId = folder === 'unfiled' ? 'unfiled' : await resolveFolder(folder)
        const { sites } = await client.listAllSites({
          ...(query ? { q: query } : {}),
          ...(folderId ? { folder: folderId } : {}),
        })
        return ok({ sites: sites.map(describe) })
      }),
  )

  server.registerTool(
    'download_site',
    {
      title: 'Download a Site',
      description:
        "Returns a one-time URL that sends the current version's files as a gzipped tar, and that version: pass it as base to upload_site after changing the files.",
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const files = await client.getFiles(site.id)
        const total = files.files.reduce((n, f) => n + f.size, 0)
        if (files.files.length > TRANSFER_LIMITS.files || total > TRANSFER_LIMITS.totalBytes) {
          return fail(
            `${site.sourceName} has ${files.files.length} files and ${total} bytes, more than the MCP server can send (${limits}). Ask the user to download it from the admin app.`,
          )
        }
        const token = await issueTicket(ctx.backend, {
          kind: 'download',
          siteId: site.id,
          version: files.version,
        })
        const url = transferUrl(token)
        return ok(
          { downloadUrl: url, version: files.version, expiresInMinutes: minutes },
          [
            `Version ${files.version} of ${site.sourceName}. Fetch it once within ${minutes} minutes:`,
            `  mkdir -p <dir> && curl -fsS '${url}' | tar -xzf - -C <dir>`,
            `Pass ${files.version} as base to upload_site when you send the changed files.`,
          ].join('\n'),
        )
      }),
  )

  server.registerTool(
    'move_site',
    {
      title: 'Move a Site to a folder',
      description: 'Put a Site in a folder, or take it out with "unfiled"',
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        folder: z.string().describe('A folder name or id, or "unfiled"'),
      }),
    },
    async ({ site: ref, folder }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const folderId = await resolveFolder(folder)
        return ok(describe(await client.updateSite(site.id, { folderId })))
      }),
  )

  return server
}

export function handleMcp(req: Request, ctx: McpContext, auth: McpAuth): Promise<Response> {
  const handler = createMcpHandler(() => createServer(ctx), { legacy: 'stateless' })
  return handler.fetch(req, {
    authInfo: { token: auth.token, clientId: auth.clientId ?? '', scopes: auth.scope },
  })
}

export type { Client }
