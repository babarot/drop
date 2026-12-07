// The Workers entry point. Every request reaches the Worker before static assets, and the host
// decides what is served (ADR-022): the MCP host serves only MCP, OAuth and the one-time URLs; any
// other host is the admin host, which serves the shared app and the admin app's assets, and never
// the MCP endpoints.

import { Hono } from 'hono'
import { app } from './app'
import type { DropEnv } from './backend/types'
import { type Env, workersBackend } from './backend/workers'
import { runPageText } from './lib/page-text'
import { handleMcpHost } from './mcp'

const worker = new Hono<{ Bindings: Env } & DropEnv>()

worker.use('*', async (c, next) => {
  c.set('backend', workersBackend(c.env, c.executionCtx))
  await next()
})
worker.route('/', app)

// Paths the shared app answers; everything else on the admin host is a static asset
const isAppPath = (path: string) =>
  ['/', '/llms.txt', '/login', '/logout', '/sites'].includes(path) ||
  path.startsWith('/api/') ||
  path.startsWith('/p/') ||
  (path.startsWith('/sites/') && !path.startsWith('/sites/assets/'))

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url)
    if (env.MCP_HOST && url.hostname === env.MCP_HOST) return handleMcpHost(req, env, ctx)
    if (isAppPath(url.pathname)) return worker.fetch(req, env, ctx)
    return env.ASSETS.fetch(req)
  },
  // Every minute: build the page text index a little further (ADR-026)
  async scheduled(_event, env, ctx) {
    await runPageText(workersBackend(env, ctx))
  },
} satisfies ExportedHandler<Env>
