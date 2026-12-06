// drop mcp: an MCP server on stdio, for agents (ADR-011). Each tool is one of the CLI's site commands
// and calls the same code with the same credentials, so the agent can do what the CLI's token
// allows and nothing more. There is no tool that deletes, and none that publishes: making a Site
// public is left to the user. Without a token it logs in from the browser with read and write only.
//
// stdout carries the protocol, so nothing else may be written there.

import { McpServer } from '@modelcontextprotocol/server'
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio'
import * as z from 'zod'
import type { SiteMeta } from '../shared/api'
import { ApiError, type Client } from '../shared/client'
import * as cmd from './commands'
import { embedded } from './embedded'

type Result = {
  content: { type: 'text'; text: string }[]
  structuredContent?: Record<string, unknown>
  isError?: boolean
}

const ok = (value: Record<string, unknown>): Result => ({
  content: [{ type: 'text', text: JSON.stringify(value, null, 2) }],
  structuredContent: value,
})

// How drop mcp logs in when it has no token, or its token was revoked: the same browser login as
// drop auth login, started by the first tool call. login resolves with a client that uses the new
// token once the user approves
export interface McpLogin {
  loggedIn: boolean
  login(shown: (page: string, code: string) => void): Promise<Client>
}

const withUrl = (ctx: cmd.Context, site: SiteMeta) => ({ ...site, url: cmd.siteUrl(ctx, site.id) })

const siteRef = z.string().describe("The Site's id or its source name")

export function createMcpServer(
  ctx: cmd.Context,
  explain: (e: unknown) => string,
  auth: McpLogin,
): McpServer {
  let loggedIn = auth.loggedIn
  // The login under way, and the page and code to show while it waits for the user
  let pending: Promise<{ page: string; code: string }> | null = null

  const askToLogIn = async (): Promise<Result> => {
    if (pending === null) {
      pending = new Promise((resolve, reject) => {
        auth
          .login((page, code) => resolve({ page, code }))
          .then((client) => {
            ctx.client = client
            loggedIn = true
          })
          .catch(reject)
          .finally(() => {
            pending = null
          })
      })
    }
    try {
      const { page, code } = await pending
      return {
        content: [
          {
            type: 'text',
            text: `drop mcp is not logged in to ${ctx.url}. Ask the user to open ${page} and approve it if the page shows the code ${code}, then call this tool again.`,
          },
        ],
        isError: true,
      }
    } catch (e) {
      return { content: [{ type: 'text', text: explain(e) }], isError: true }
    }
  }

  // A refused request is told to the agent as a tool error, so it can act on the message (a stale
  // base, a missing scope) instead of the call failing
  const run = async (work: () => Promise<Record<string, unknown>>): Promise<Result> => {
    if (!loggedIn) return askToLogIn()
    try {
      return ok(await work())
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) {
        loggedIn = false
        return askToLogIn()
      }
      return { content: [{ type: 'text', text: explain(e) }], isError: true }
    }
  }

  const conventions = `${ctx.url}/llms.txt`
  const server = new McpServer(
    { name: 'drop', version: embedded()?.version ?? 'dev' },
    {
      instructions: [
        `drop (${ctx.url}) keeps HTML pages as Sites with versions, private until the user publishes or shares them.`,
        `Before writing HTML for drop, read the conventions: the resource drop://llms.txt (also at ${conventions}).`,
        'To change a Site, get or download it first and pass its version as base to upload_site; if someone saved a newer version meanwhile, upload_site fails and you should get the Site again.',
      ].join(' '),
    },
  )

  server.registerResource(
    'conventions',
    'drop://llms.txt',
    {
      title: 'How to write HTML for drop',
      description: `The conventions uploaded HTML should follow (${conventions})`,
      mimeType: 'text/plain',
    },
    async (uri) => {
      const res = await fetch(conventions)
      return { contents: [{ uri: uri.href, mimeType: 'text/plain', text: await res.text() }] }
    },
  )

  server.registerTool(
    'create_site',
    {
      title: 'Create a Site',
      description: `Create a new Site from a local HTML file or directory (path), or from HTML text (html). Follow the conventions at drop://llms.txt. Returns the Site with its url and version.`,
      inputSchema: z.object({
        path: z.string().optional().describe('A local HTML file, or a directory with index.html'),
        html: z.string().optional().describe('The HTML of a one-page Site, instead of path'),
        name: z
          .string()
          .optional()
          .describe(
            'The source name (unique). Required with html; with path, defaults to the file or directory name',
          ),
        folder: z.string().optional().describe('A folder name or id to put the Site in'),
        entry: z
          .string()
          .optional()
          .describe('For a directory: the page to open, if not index.html'),
      }),
    },
    async (args) =>
      run(async () => {
        if ((args.path === undefined) === (args.html === undefined)) {
          throw new Error('pass either path or html')
        }
        if (args.html !== undefined) {
          if (!args.name) throw new Error('name is required with html')
          const site = await cmd.siteCreateFromHtml(ctx, args.html, {
            name: args.name,
            ...(args.folder ? { folder: args.folder } : {}),
          })
          return withUrl(ctx, site)
        }
        const site = await cmd.siteCreate(ctx, args.path as string, {
          ...(args.name ? { name: args.name } : {}),
          ...(args.folder ? { folder: args.folder } : {}),
          ...(args.entry ? { entry: args.entry } : {}),
        })
        return withUrl(ctx, site)
      }),
  )

  server.registerTool(
    'upload_site',
    {
      title: 'Upload a new version of a Site',
      description:
        'Send a new version of an existing Site: a directory (its whole tree), a file (its entry page), or HTML text (its entry page). base is the version the change was made on, from get_site or download_site; if the Site has a newer version, this fails and nothing changes.',
      inputSchema: z.object({
        site: siteRef
          .optional()
          .describe(
            "The Site's id or source name. May be left out for a directory made by download_site",
          ),
        path: z.string().optional().describe('A local directory or HTML file'),
        html: z.string().optional().describe('The new HTML of the entry page, instead of path'),
        base: z.number().int().min(1).describe('The version the change was made on'),
        entry: z.string().optional().describe('For a directory: the page to open'),
      }),
    },
    async (args) =>
      run(async () => {
        if ((args.path === undefined) === (args.html === undefined)) {
          throw new Error('pass either path or html')
        }
        if (args.html !== undefined) {
          if (!args.site) throw new Error('site is required with html')
          return withUrl(ctx, await cmd.siteUploadHtml(ctx, args.site, args.html, args.base))
        }
        const site = await cmd.siteUpload(ctx, args.site, args.path as string, {
          base: args.base,
          ...(args.entry ? { entry: args.entry } : {}),
        })
        return withUrl(ctx, site)
      }),
  )

  server.registerTool(
    'get_site',
    {
      title: 'Get a Site',
      description: 'A Site with its url, its current version and the paths of its files.',
      inputSchema: z.object({ site: siteRef }),
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      run(async () => {
        const site = await cmd.resolveSite(ctx, args.site)
        const tree = await ctx.client.getFiles(site.id)
        return { ...withUrl(ctx, site), entry: tree.entry, files: tree.files.map((f) => f.path) }
      }),
  )

  server.registerTool(
    'list_sites',
    {
      title: 'List Sites',
      description: 'The Sites, newest first, optionally in one folder or matching a query.',
      inputSchema: z.object({
        folder: z.string().optional().describe('A folder name or id, or "unfiled"'),
        query: z.string().optional().describe('Text to find in titles and source names'),
      }),
      annotations: { readOnlyHint: true },
    },
    async (args) =>
      run(async () => {
        const sites = await cmd.siteList(ctx, {
          ...(args.folder ? { folder: args.folder } : {}),
          ...(args.query ? { query: args.query } : {}),
        })
        return { sites: sites.map((s) => withUrl(ctx, s)) }
      }),
  )

  server.registerTool(
    'download_site',
    {
      title: 'Download a Site',
      description:
        "Write a Site's current files into a new or empty local directory, with a marker that lets upload_site send the directory back. Returns the version to pass as base.",
      inputSchema: z.object({
        site: siteRef,
        dir: z.string().describe('A new or empty local directory'),
      }),
    },
    async (args) =>
      run(async () => {
        const got = await cmd.siteDownload(ctx, args.site, args.dir)
        return { ...withUrl(ctx, got.site), dir: got.dir, files: got.files }
      }),
  )

  server.registerTool(
    'move_site',
    {
      title: 'Move a Site to a folder',
      description: 'Put a Site in a folder, or take it out with "unfiled".',
      inputSchema: z.object({
        site: siteRef,
        folder: z.string().describe('A folder name or id, or "unfiled"'),
      }),
    },
    async (args) => run(async () => withUrl(ctx, await cmd.siteMove(ctx, args.site, args.folder))),
  )

  server.registerTool(
    'share_site',
    {
      title: 'Share a private Site',
      description:
        'Issue a link that opens a private Site for a short time. Needs the publish scope.',
      inputSchema: z.object({ site: siteRef }),
    },
    async (args) => run(async () => ({ ...(await cmd.siteShare(ctx, args.site)) })),
  )

  return server
}

// Resolves when the client closes the connection (stdin ends)
export async function serveMcp(
  ctx: cmd.Context,
  explain: (e: unknown) => string,
  auth: McpLogin,
): Promise<void> {
  const server = createMcpServer(ctx, explain, auth)
  const closed = new Promise<void>((resolve) => {
    server.server.onclose = resolve
  })
  await server.connect(new StdioServerTransport())
  await closed
}
