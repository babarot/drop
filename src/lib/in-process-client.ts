// The admin API client (shared/client.ts) called inside this process, without HTTP. The caller
// picks who the requests are made as by passing the AuthProvider; everything else (the CSRF header,
// each route's scope check) runs as for a request from outside. Used by the MCP tools (as the
// OAuth client, with its scopes) and by drop serve --seed (as the admin)

import { Hono } from 'hono'
import { type Client, createClient } from '../../shared/client'
import { app } from '../app'
import type { AuthProvider, Backend, DropEnv } from '../backend/types'

// origin is the one the API sees, and what it builds absolute URLs (share links) from: the MCP
// server passes drop's public origin so those URLs work outside this process
export function inProcessClient(
  backend: Backend,
  auth: AuthProvider,
  origin = 'http://drop.internal',
): Client {
  // An app of its own, never served: only this client calls it
  const local = new Hono<DropEnv>()
  local.use('*', async (c, next) => {
    c.set('backend', { ...backend, auth })
    await next()
  })
  local.route('/', app)
  return createClient({
    baseUrl: origin,
    // The API requires Content-Length on uploads, which a real fetch adds and app.request does not
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const req =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      if (req.body === null) return local.request(req)
      const body = await req.arrayBuffer()
      const headers = new Headers(req.headers)
      headers.set('Content-Length', String(body.byteLength))
      return local.request(new Request(req.url, { method: req.method, headers, body }))
    }) as typeof fetch,
  })
}
