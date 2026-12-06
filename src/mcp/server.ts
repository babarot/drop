// The MCP endpoint (ADR-022, ADR-023). Stateless: a server is built per request. Every tool calls
// the admin API in this process as the OAuth client, with the scopes of its token, so the API's own
// checks decide what it may do; a client given every scope can do everything the admin app can.
// A Site's files do not travel through MCP, apart from one HTML page or one text file read: a tool
// returns a one-time URL and the client sends or fetches them with an ordinary HTTP request.
// Skills (src/mcp/skills.ts) are served beside the tools; nothing here relies on a client reading them.

import { createMcpHandler, McpServer } from '@modelcontextprotocol/server'
import type { SkillCatalog } from '@modelcontextprotocol/server/ext/skills'
import * as z from 'zod'
import themingGuide from '../../docs/theming.md'
import { type FolderMeta, SCOPES, type Scope, type SiteMeta } from '../../shared/api'
import { ApiError, type Client, StaleBaseError } from '../../shared/client'
import { sendPatch } from '../../shared/upload'
import { skillCatalog } from './skills'
import { issueTicket, TICKET_LIFETIME_MS } from './tickets'
import { TRANSFER_LIMITS, type TransferContext } from './transfer'

export type McpAuth = { token: string; clientId?: string; scope: string[] }

// The scopes an MCP client's requests carry: those of the API that its token holds. A connection
// approved before ADR-023 holds read and write only, until it is approved again
export function mcpPrincipalScopes(granted: string[]): Scope[] {
  return SCOPES.filter((s) => granted.includes(s))
}

// The most bytes read_file returns, so a file fits in a tool result; larger ones are downloaded
export const READ_FILE_MAX_BYTES = 100 * 1024
// How many Sites search_sites returns when not told, and at most (the API's own cap)
const SEARCH_DEFAULT = 30
const SEARCH_MAX = 100

// What a tool does, for clients that ask the person before some calls (MCP tool annotations).
// destructiveHint defaults to true for a tool that writes, so it is set on every one
const reads = { readOnlyHint: true, openWorldHint: false } as const
const writes = { readOnlyHint: false, destructiveHint: false, openWorldHint: false } as const
const destroys = { readOnlyHint: false, destructiveHint: true, openWorldHint: false } as const

// Content types read_file returns as text
const isText = (contentType: string) =>
  contentType.startsWith('text/') || ['application/json', 'image/svg+xml'].includes(contentType)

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
  const folderNames = async () =>
    new Map((await client.listFolders()).folders.map((f) => [f.id, f.name]))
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
      if (e instanceof ApiError) {
        // A connection approved before every scope was offered (ADR-023) lacks the new ones
        if (e.status === 403 && /lacks the \w+ scope/.test(e.message)) {
          return fail(`${e.message}. Ask the user to reconnect drop (the MCP server) to grant it.`)
        }
        return fail(e.message)
      }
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
        'You can also delete Sites and files, make Sites public or private, and issue share links. Deleting a Site cannot be undone, and publishing or sharing lets others read it: confirm with the user before you do either, unless they asked for it.',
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
      annotations: writes,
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
      annotations: writes,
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
      annotations: reads,
      description: 'A Site with its url, current version and the paths of its files',
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const files = await client.getFiles(site.id)
        const names = await folderNames()
        return ok({
          ...describe(site),
          folder: site.folderId ? (names.get(site.folderId) ?? null) : null,
          version: files.version,
          entry: files.entry,
          files: files.files.map((f) => f.path),
        })
      }),
  )

  server.registerTool(
    'search_sites',
    {
      title: 'Search Sites',
      annotations: reads,
      description: `Sites, newest first (by when they were created), a page at a time: by words in the title or source name, by folder, or by visibility. Each says when it last changed (a new version, or being made public or private). Returns total; pass offset to get the next page (${SEARCH_DEFAULT} by default, at most ${SEARCH_MAX}).`,
      inputSchema: z.object({
        query: z.string().optional().describe('Words to match in the title or source name'),
        folder: z.string().optional().describe('A folder name or id, or "unfiled"'),
        published: z
          .boolean()
          .optional()
          .describe('Only public (true) or only private (false) Sites'),
        limit: z.number().int().min(1).max(SEARCH_MAX).optional(),
        offset: z.number().int().min(0).optional(),
      }),
    },
    async ({ query, folder, published, limit, offset }) =>
      run(async () => {
        const folderId = folder === 'unfiled' ? 'unfiled' : await resolveFolder(folder)
        const page = await client.listSites({
          ...(query ? { q: query } : {}),
          ...(folderId ? { folder: folderId } : {}),
          ...(published !== undefined ? { published } : {}),
          limit: limit ?? SEARCH_DEFAULT,
          offset: offset ?? 0,
        })
        const names = await folderNames()
        return ok({
          total: page.total,
          offset: offset ?? 0,
          sites: page.sites.map((site) => ({
            id: site.id,
            name: site.sourceName,
            title: site.title,
            version: site.version,
            published: site.published,
            folder: site.folderId ? (names.get(site.folderId) ?? null) : null,
            updated: site.updatedAt,
          })),
        })
      }),
  )

  server.registerTool(
    'list_versions',
    {
      title: "List a Site's versions",
      annotations: reads,
      description: 'The versions of a Site, newest first, with their titles, dates and file counts',
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const { versions } = await client.listVersions(site.id)
        return ok({
          name: site.sourceName,
          versions: versions.map((v) => ({
            version: v.version,
            title: v.title,
            createdAt: v.createdAt,
            current: v.current,
            entry: v.entryPath,
            files: v.fileCount,
          })),
        })
      }),
  )

  server.registerTool(
    'read_file',
    {
      title: 'Read a file of a Site',
      annotations: reads,
      description: `The text of one file of a Site, in its current version or an older one. Only text files up to ${READ_FILE_MAX_BYTES / 1024} KB; use download_site for others.`,
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        path: z.string().describe('The path of the file in the Site, such as index.html'),
        version: z
          .number()
          .int()
          .min(1)
          .optional()
          .describe('A version; the current one if left out'),
      }),
    },
    async ({ site: ref, path, version }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const v = version ?? site.version
        const { files } = await client.getVersionFiles(site.id, v)
        const file = files.find((f) => f.path === path)
        if (!file) return fail(`version ${v} of ${site.sourceName} has no file ${path}`)
        if (!isText(file.contentType)) return fail(`${path} is not a text file; use download_site`)
        if (file.size > READ_FILE_MAX_BYTES) {
          return fail(
            `${path} has ${file.size} bytes, more than read_file returns; use download_site`,
          )
        }
        const text = await client.readFileText(site.id, v, path)
        return { content: [{ type: 'text', text }], structuredContent: { path, version: v, text } }
      }),
  )

  server.registerTool(
    'download_site',
    {
      title: 'Download a Site',
      annotations: reads,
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
    'move_sites',
    {
      title: 'Move Sites to a folder',
      annotations: writes,
      description: 'Put Sites in a folder, or take them out with "unfiled" (up to 100 at once)',
      inputSchema: z.object({
        sites: z.array(z.string()).min(1).max(100).describe("The Sites' ids or source names"),
        folder: z.string().describe('A folder name or id, or "unfiled"'),
      }),
    },
    async ({ sites, folder }) =>
      run(async () => {
        const folderId = await resolveFolder(folder)
        // Names are looked up together in one request, not one per Site
        const names = sites.filter((ref) => !SITE_ID_RE.test(ref))
        const byName = new Map<string, string>()
        if (names.length > 0) {
          for (const site of await client.findSitesBySourceNames(names)) {
            byName.set(site.sourceName, site.id)
          }
        }
        const unknown = sites.filter((ref) => !SITE_ID_RE.test(ref) && !byName.has(ref))
        const ids = sites.flatMap((ref) =>
          SITE_ID_RE.test(ref) ? [ref] : byName.has(ref) ? [byName.get(ref) as string] : [],
        )
        const result =
          ids.length > 0 ? await client.moveSites(ids, folderId) : { moved: [], missing: [] }
        return ok({ moved: result.moved, missing: [...result.missing, ...unknown] })
      }),
  )

  server.registerTool(
    'delete_files',
    {
      title: 'Delete files from a Site',
      annotations: writes,
      description:
        'Make a new version of a Site without the given files, on top of base. The files stay in older versions, so restore_version brings them back. To delete the main page, pass a new entry too.',
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        base: z.number().int().min(1).describe('The version this change was made on'),
        paths: z.array(z.string()).min(1).describe('The paths of the files to delete'),
        entry: z.string().optional().describe('A new main page, when the current one is deleted'),
      }),
    },
    async ({ site: ref, base, paths, entry }) =>
      run(async () => {
        const site = await resolveSite(ref)
        return ok(
          describe(
            await sendPatch(client, site.id, base, {
              delete: paths,
              ...(entry !== undefined ? { entry } : {}),
            }),
          ),
        )
      }),
  )

  server.registerTool(
    'restore_version',
    {
      title: 'Restore an older version',
      annotations: writes,
      description:
        'Add the content of an older version as a new version (nothing is overwritten, so this can itself be undone). Without version, the one before the current. A restore has no base and is not refused when a version was saved meanwhile: check list_versions first and name the version.',
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        version: z.number().int().min(1).optional(),
      }),
    },
    async ({ site: ref, version }) =>
      run(async () => {
        const site = await resolveSite(ref)
        return ok(describe(await client.restore(site.id, version)))
      }),
  )

  server.registerTool(
    'set_published',
    {
      title: 'Make a Site public or private',
      annotations: destroys,
      description:
        'Make a Site public (anyone with its URL can read it) or private again. Confirm with the user before making a Site public, unless they asked for it.',
      inputSchema: z.object({
        site: z.string().describe("The Site's id or source name"),
        published: z.boolean(),
      }),
    },
    async ({ site: ref, published }) =>
      run(async () => {
        const site = await resolveSite(ref)
        return ok(describe(await client.updateSite(site.id, { published })))
      }),
  )

  server.registerTool(
    'share_link',
    {
      title: 'Issue a share link',
      annotations: destroys,
      description:
        'A link that lets anyone read a private Site, every file of it, until it expires. Not for a published Site: give its own URL. Confirm with the user before issuing one, unless they asked for it.',
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        const link = await client.getShareLink(site.id)
        return ok({ url: link.url, expiresInSeconds: link.expiresIn })
      }),
  )

  server.registerTool(
    'delete_site',
    {
      title: 'Delete a Site',
      annotations: destroys,
      description:
        'Delete a Site with all its versions. This cannot be undone: confirm with the user first, unless they asked for it. Asking to delete a kind of Site (all the test pages) is not asking for particular Sites: show them the list first.',
      inputSchema: z.object({ site: z.string().describe("The Site's id or source name") }),
    },
    async ({ site: ref }) =>
      run(async () => {
        const site = await resolveSite(ref)
        await client.deleteSite(site.id)
        return ok({ deleted: site.sourceName, id: site.id })
      }),
  )

  const describeFolder = (f: FolderMeta) => ({ id: f.id, name: f.name, sites: f.siteCount })

  server.registerTool(
    'list_folders',
    {
      title: 'List folders',
      annotations: reads,
      description: 'The folders, in their order, with how many Sites each holds',
      inputSchema: z.object({}),
    },
    async () =>
      run(async () => ok({ folders: (await client.listFolders()).folders.map(describeFolder) })),
  )

  server.registerTool(
    'create_folder',
    {
      title: 'Create a folder',
      annotations: writes,
      description: 'Create a folder, at the end of the order',
      inputSchema: z.object({ name: z.string().min(1) }),
    },
    async ({ name }) => run(async () => ok(describeFolder(await client.createFolder(name)))),
  )

  server.registerTool(
    'update_folder',
    {
      title: 'Rename or reorder a folder',
      annotations: writes,
      description: 'Rename a folder, or move it to another place in the order (0 is first)',
      inputSchema: z.object({
        folder: z.string().describe('A folder name or id'),
        name: z.string().min(1).optional(),
        position: z.number().int().min(0).optional(),
      }),
    },
    async ({ folder, name, position }) =>
      run(async () => {
        const id = await resolveFolder(folder)
        if (id === null) return fail('name a folder')
        let updated = name !== undefined ? await client.updateFolder(id, { name }) : undefined
        if (position !== undefined) {
          // The order is the folders' positions: renumber them all, as the admin app does when a
          // folder is dragged
          const all = (await client.listFolders()).folders
          const order = all.filter((f) => f.id !== id)
          const target = all.find((f) => f.id === id)
          if (!target) return fail(`no folder ${folder}`)
          order.splice(Math.min(position, order.length), 0, target)
          // One request renumbers every folder, so the order never stops half changed
          await client.setFolderOrder(order.map((f) => f.id))
          updated = undefined
        }
        const result = updated ?? (await client.listFolders()).folders.find((f) => f.id === id)
        return result ? ok(describeFolder(result)) : fail(`no folder ${folder}`)
      }),
  )

  server.registerTool(
    'delete_folder',
    {
      title: 'Delete a folder',
      annotations: destroys,
      description:
        'Delete a folder. Its Sites are not deleted; they become unfiled. Confirm with the user first, unless they asked for it.',
      inputSchema: z.object({ folder: z.string().describe('A folder name or id') }),
    },
    async ({ folder }) =>
      run(async () => {
        const id = await resolveFolder(folder)
        if (id === null) return fail('name a folder')
        await client.deleteFolder(id)
        return ok({ deleted: folder })
      }),
  )

  return server
}

export async function handleMcp(
  req: Request,
  ctx: McpContext,
  auth: McpAuth,
  skills: Promise<SkillCatalog | null> = skillCatalog(),
): Promise<Response> {
  const catalog = await skills
  const handler = createMcpHandler(
    () => {
      const server = createServer(ctx)
      try {
        catalog?.attach(server)
      } catch (e) {
        // Skills only guide: a server without them still has its tools (ADR-024)
        console.error('MCP skills are not served:', e)
      }
      return server
    },
    { legacy: 'stateless' },
  )
  return handler.fetch(req, {
    authInfo: { token: auth.token, clientId: auth.clientId ?? '', scopes: auth.scope },
  })
}

export type { Client }
