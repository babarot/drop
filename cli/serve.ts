// drop serve, the development server: run drop without Cloudflare (Bun backend). Binds only to
// 127.0.0.1 and serves the admin UI, delivery and admin API just like drop. Data lives in dataDir
// (SQLite and the Object store)

import { Database } from 'bun:sqlite'
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { extname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Hono } from 'hono'
import { app } from '../src/app'
import { applyMigrations, bunBackend, type Migration } from '../src/backend/bun'
import { isLocalHost, type ServeAuth, serveAuth } from '../src/backend/serve-auth'
import type { Backend, DropEnv } from '../src/backend/types'
import { runPageText } from '../src/lib/page-text'

// drop serve runs from the repository: migrations and the admin SPA build are read from it
const repo = fileURLToPath(new URL('..', import.meta.url))
// As often as the Worker's cron (wrangler.toml)
const PAGE_TEXT_INTERVAL_MS = 60 * 1000

function migrations(): Migration[] {
  const dir = join(repo, 'migrations')
  return readdirSync(dir)
    .filter((f) => f.endsWith('.sql'))
    .map((name) => ({ name, sql: readFileSync(join(dir, name), 'utf8') }))
}

const TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
}

// The admin SPA build (/sites/...). As with Workers' ASSETS, 404 if the file does not exist
function assets(): { fetch(req: Request): Promise<Response> } {
  const root = join(repo, 'app', 'dist')
  return {
    async fetch(req) {
      const path = decodeURIComponent(new URL(req.url).pathname)
      const source = join(root, ...path.split('/').filter((s) => s !== '..'))
      if (!existsSync(source)) return new Response('not found', { status: 404 })
      return new Response(Bun.file(source), {
        headers: { 'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream' },
      })
    },
  }
}

// A secret in the data directory. Created if missing, in a file only the user can read
function secret(dataDir: string, name: string): string {
  const path = join(dataDir, name)
  if (existsSync(path)) return readFileSync(path, 'utf8').trim()
  const value = [...crypto.getRandomValues(new Uint8Array(32))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  writeFileSync(path, value, { mode: 0o600 })
  chmodSync(path, 0o600)
  return value
}

export interface LocalServer {
  url: string
  auth: ServeAuth
  backend: Backend
  stop(): void
}

export function startServer(opts: { dataDir: string; port: number }): LocalServer {
  mkdirSync(opts.dataDir, { recursive: true, mode: 0o700 })
  const raw = new Database(join(opts.dataDir, 'drop.db'))
  raw.exec('PRAGMA journal_mode = WAL')
  applyMigrations(raw, migrations())
  // A browser signs in only with the one-time URL printed to the terminal
  const auth = serveAuth(secret(opts.dataDir, 'session-secret'))
  const backend = bunBackend({
    raw,
    blobsDir: join(opts.dataDir, 'blobs'),
    auth,
    assets: assets(),
    previewSecret: secret(opts.dataDir, 'preview-secret'),
  })

  const server = new Hono<DropEnv>()
  server.use('*', async (c, next) => {
    // DNS rebinding defense (an attacker's domain pointed at 127.0.0.1 must not be treated as
    // same-origin)
    if (!isLocalHost(c.req.header('Host'))) return c.text('forbidden', 403)
    c.set('backend', backend)
    await next()
  })
  // Serve admin SPA files before the shared app, like Workers' asset-first
  server.get('/sites/assets/*', (c) => backend.assets.fetch(c.req.raw))
  server.route('/', app)

  const bun = Bun.serve({ hostname: '127.0.0.1', port: opts.port, fetch: server.fetch })
  // What the Worker's cron does every minute: build the page text index a little further
  // (ADR-026). One run at a time
  let indexing = false
  const indexPages = async () => {
    if (indexing) return
    indexing = true
    try {
      await runPageText(backend)
    } catch (e) {
      console.error('page text: run failed', e)
    } finally {
      indexing = false
    }
  }
  const timer = setInterval(indexPages, PAGE_TEXT_INTERVAL_MS)
  void indexPages()
  return {
    url: `http://127.0.0.1:${bun.port}`,
    auth,
    backend,
    stop: () => {
      clearInterval(timer)
      bun.stop(true)
    },
  }
}
