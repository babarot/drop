// The drop CLI's commands (cli/main.ts runs them). Run drop help for the list.
//
// Every command but serve talks to a drop through the admin API, with the client token drop auth
// login got from it (ADR-017). Which drop: --url, else DROP_URL, else the one logged in to last,
// else a drop serve on this machine. DROP_TOKEN overrides the stored token (for CI and agents).

import { existsSync, readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { matchCode, SCOPES, type Scope } from '../shared/api'
import { ApiError, type Client, createClient } from '../shared/client'
import * as cmd from './commands'
import {
  ConfigError,
  clientTokenPath,
  dataDir,
  LOCAL_PORT,
  LOCAL_URL,
  normalizeUrl,
  readCredentials,
  writeCredentials,
} from './config'
import { embedded } from './embedded'
import { browserLogin, defaultClientName, openInBrowser } from './login'
import { serveMcp } from './mcp'

const USAGE = `usage: drop <command> [flags]

  auth login [--url U] [--name N] [--scopes read,write,publish]
                                   log in from the browser and keep a client token
  auth logout [--url U]            forget the client token (revoke it in the admin app)
  auth status [--url U]            show which drop and token commands use

  site create <path> [--name N] [--folder F] [--entry P]
                                   make a Site from an HTML file or a directory
  site upload [<site>] <path> [--base N | --force] [--entry P]
                                   change a Site with a file (its entry) or a directory
  site view <site>                 show a Site
  site list [--folder F] [--query Q]
  site download <site> [<dir>]     fetch a Site's files and its version
  site move <site> <folder|unfiled>
  site publish <site> | site unpublish <site>
  site share <site>                issue a share link

  folder list | folder create <name> | folder rename <folder> <name> | folder delete <folder>

  mcp [--url U]                    run an MCP server on stdio for agents, with this CLI's login
  version                          print the version of this binary

  <site> is a Site's id or its source name. Every site and folder command takes --url U and --json.

Running drop on this machine (to try it without Cloudflare, or to develop it):

  serve [--port N] [--no-open]     run a local drop on 127.0.0.1 (default ${LOCAL_PORT}) and log the
                                   browser in to its admin app; the CLI here uses it without
                                   auth login`

const isLocal = (url: string) => {
  const u = new URL(url)
  return (u.hostname === '127.0.0.1' || u.hostname === 'localhost') && u.port === String(LOCAL_PORT)
}

// Which drop a command talks to, and with which token
function target(urlFlag: string | undefined): { url: string; token: string | undefined } {
  const creds = readCredentials()
  const url = normalizeUrl(urlFlag ?? process.env.DROP_URL ?? creds.default ?? LOCAL_URL)
  let token = process.env.DROP_TOKEN || creds.hosts[url]?.token
  // A drop serve on this machine leaves a client token for its own CLI
  if (!token && isLocal(url) && existsSync(clientTokenPath(dataDir()))) {
    token = readFileSync(clientTokenPath(dataDir()), 'utf8').trim()
  }
  return { url, token }
}

function context(urlFlag: string | undefined, json: boolean): cmd.Context {
  const { url, token } = target(urlFlag)
  const client = createClient({
    baseUrl: url,
    ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}),
  })
  return { url, client, say: json ? () => {} : (line) => console.log(line) }
}

// The login drop mcp starts from a tool call. It asks for read and write only: publishing and
// deleting are left to the user. The token is stored as this machine's login to that drop, as
// drop auth login does
async function mcpLogin(url: string, shown: (page: string, code: string) => void): Promise<Client> {
  const got = await browserLogin({
    url,
    name: `${defaultClientName()} (mcp)`,
    scopes: ['read', 'write'],
    open: (page) => {
      shown(page, matchCode(new URL(page).searchParams.get('challenge') ?? ''))
      // stdout is the protocol, and a failure to open is told by the page URL already
      openInBrowser(page, () => {})
    },
    say: () => {},
  })
  const creds = readCredentials()
  creds.hosts[url] = { token: got.token, id: got.id, name: got.name, scopes: got.scopes }
  creds.default ??= url
  writeCredentials(creds)
  return createClient({ baseUrl: url, headers: { Authorization: `Bearer ${got.token}` } })
}

function parseScopes(raw: string | undefined): Scope[] {
  if (raw === undefined) return ['read', 'write', 'publish']
  const asked = raw.split(',').map((s) => s.trim())
  const bad = asked.find((s) => !(SCOPES as readonly string[]).includes(s))
  if (bad) throw new ConfigError(`unknown scope ${bad} (scopes: ${SCOPES.join(', ')})`)
  return SCOPES.filter((s) => asked.includes(s))
}

function need(value: string | undefined, what: string): string {
  if (value === undefined) throw new ConfigError(`missing ${what}\n\n${USAGE}`)
  return value
}

async function auth(sub: string | undefined, flags: Flags): Promise<unknown> {
  const creds = readCredentials()
  switch (sub) {
    case 'login': {
      const url = normalizeUrl(flags.url ?? process.env.DROP_URL ?? creds.default ?? LOCAL_URL)
      const got = await browserLogin({
        url,
        name: flags.name ?? defaultClientName(),
        scopes: parseScopes(flags.scopes),
        open: (page) => openInBrowser(page, (line) => console.error(line)),
        say: (line) => console.error(line),
      })
      creds.hosts[url] = { token: got.token, id: got.id, name: got.name, scopes: got.scopes }
      creds.default = url
      writeCredentials(creds)
      console.error(`logged in to ${url} as ${got.name} (${got.scopes.join(', ')})`)
      return { url, id: got.id, name: got.name, scopes: got.scopes }
    }
    case 'logout': {
      const url = normalizeUrl(flags.url ?? process.env.DROP_URL ?? creds.default ?? LOCAL_URL)
      const had = creds.hosts[url]
      delete creds.hosts[url]
      if (creds.default === url) delete creds.default
      writeCredentials(creds)
      if (had) {
        console.error(
          `forgot the token for ${url}. Revoke "${had.name}" in the admin app to end it`,
        )
      } else {
        console.error(`not logged in to ${url}`)
      }
      return { url }
    }
    case 'status': {
      const { url, token } = target(flags.url)
      const stored = creds.hosts[url]
      const source = process.env.DROP_TOKEN
        ? 'DROP_TOKEN'
        : stored
          ? `${stored.name} (${stored.scopes.join(', ')})`
          : token
            ? 'the client token of drop serve on this machine'
            : undefined
      if (!source)
        throw new ConfigError(`not logged in to ${url}; run drop auth login --url ${url}`)
      const ctx = context(flags.url, false)
      await ctx.client.listSites({ limit: 1 })
      console.log(`${url}: logged in with ${source}`)
      return { url, token: source }
    }
    default:
      throw new ConfigError(USAGE)
  }
}

async function site(sub: string | undefined, args: string[], flags: Flags): Promise<unknown> {
  const ctx = context(flags.url, flags.json)
  switch (sub) {
    case 'create':
      return cmd.siteCreate(ctx, need(args[0], '<path>'), {
        ...(flags.name ? { name: flags.name } : {}),
        ...(flags.folder ? { folder: flags.folder } : {}),
        ...(flags.entry ? { entry: flags.entry } : {}),
      })
    case 'upload': {
      const [siteRef, path] = args.length >= 2 ? [args[0], args[1]] : [undefined, args[0]]
      let base: number | undefined
      if (flags.base !== undefined) {
        base = Number(flags.base)
        if (!Number.isInteger(base) || base < 1) throw new ConfigError('invalid --base')
      }
      if (base !== undefined && flags.force)
        throw new ConfigError('pass --base or --force, not both')
      return cmd.siteUpload(ctx, siteRef, need(path, '<path>'), {
        ...(base !== undefined ? { base } : {}),
        ...(flags.force ? { force: true } : {}),
        ...(flags.entry ? { entry: flags.entry } : {}),
      })
    }
    case 'view':
      return cmd.siteView(ctx, need(args[0], '<site>'))
    case 'list':
      return cmd.siteList(ctx, {
        ...(flags.folder ? { folder: flags.folder } : {}),
        ...(flags.query ? { query: flags.query } : {}),
      })
    case 'download':
      return cmd.siteDownload(ctx, need(args[0], '<site>'), args[1])
    case 'move':
      return cmd.siteMove(ctx, need(args[0], '<site>'), need(args[1], '<folder>'))
    case 'publish':
    case 'unpublish':
      return cmd.sitePublish(ctx, need(args[0], '<site>'), sub === 'publish')
    case 'share':
      return cmd.siteShare(ctx, need(args[0], '<site>'))
    default:
      throw new ConfigError(USAGE)
  }
}

async function folder(sub: string | undefined, args: string[], flags: Flags): Promise<unknown> {
  const ctx = context(flags.url, flags.json)
  switch (sub) {
    case 'list':
      return cmd.folderList(ctx)
    case 'create':
      return cmd.folderCreate(ctx, need(args[0], '<name>'))
    case 'rename':
      return cmd.folderRename(ctx, need(args[0], '<folder>'), need(args[1], '<name>'))
    case 'delete':
      return cmd.folderDelete(ctx, need(args[0], '<folder>'))
    default:
      throw new ConfigError(USAGE)
  }
}

async function serve(flags: Flags): Promise<never> {
  const port = flags.port === undefined ? LOCAL_PORT : Number(flags.port)
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError('invalid --port')
  // Loaded only here: it brings in the whole server and SQLite
  const { startServer } = await import('./serve')
  const server = startServer({ dataDir: dataDir(), port })
  const login = `${server.url}/login?code=${server.auth.issueLoginCode()}`
  console.log(`drop: ${server.url}`)
  console.log(`admin login: ${login}`)
  console.log(`data: ${dataDir()}`)
  // The one-time URL logs this browser in to the admin app, so there is no token to type
  if (!flags['no-open']) openInBrowser(login, (line) => console.error(line))
  process.on('SIGINT', () => {
    server.stop()
    process.exit(0)
  })
  return new Promise<never>(() => {})
}

const OPTIONS = {
  url: { type: 'string' },
  json: { type: 'boolean', default: false },
  name: { type: 'string' },
  scopes: { type: 'string' },
  folder: { type: 'string' },
  entry: { type: 'string' },
  query: { type: 'string' },
  base: { type: 'string' },
  force: { type: 'boolean', default: false },
  port: { type: 'string' },
  'no-open': { type: 'boolean', default: false },
  help: { type: 'boolean', short: 'h', default: false },
} as const

type Flags = ReturnType<
  typeof parseArgs<{ options: typeof OPTIONS; allowPositionals: true }>
>['values']

export async function main(argv: string[]): Promise<number> {
  const { values: flags, positionals } = parseArgs({
    args: argv,
    options: OPTIONS,
    allowPositionals: true,
  })
  const [command, sub, ...args] = positionals
  if (flags.help || command === undefined || command === 'help') {
    console.log(USAGE)
    return 0
  }
  let result: unknown
  switch (command) {
    case 'auth':
      result = await auth(sub, flags)
      break
    case 'site':
      result = await site(sub, args, flags)
      break
    case 'folder':
      result = await folder(sub, args, flags)
      break
    case 'serve':
      return serve(flags)
    case 'mcp': {
      // stdout is the protocol: nothing is printed for a person
      const ctx = { ...context(flags.url, true), say: () => {} }
      await serveMcp(ctx, explain, {
        loggedIn: target(flags.url).token !== undefined,
        login: (shown) => mcpLogin(ctx.url, shown),
      })
      return 0
    }
    case 'version':
      console.log(embedded()?.version ?? 'dev')
      return 0
    default:
      console.error(USAGE)
      return 1
  }
  if (flags.json) console.log(JSON.stringify(result, null, 2))
  return 0
}

// A refused credential says what to do about it
export function explain(e: unknown): string {
  if (e instanceof ApiError && e.status === 401) {
    return 'not logged in, or the token was revoked: run drop auth login'
  }
  if (e instanceof ApiError && e.status === 403) return `${e.message} (log in again with --scopes)`
  return e instanceof Error ? e.message : String(e)
}
