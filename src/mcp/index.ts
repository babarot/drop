// The MCP host (ADR-022): the MCP endpoint, the OAuth endpoints and the one-time URLs, and nothing
// else. The admin app, /api and delivery are never served on it, and these are never served on the
// admin host.

import { OAuthProvider } from '@cloudflare/workers-oauth-provider'
import { eq } from 'drizzle-orm'
import type { Scope } from '../../shared/api'
import type { AuthProvider } from '../backend/types'
import { type Env, workersBackend } from '../backend/workers'
import { mcpClients } from '../db/schema'
import { inProcessClient } from '../lib/in-process-client'
import { handleAuthorize, MCP_SCOPES, type McpProps } from './authorize'
import { handleMcp, type McpAuth, type McpContext, mcpPrincipalScopes } from './server'
import { handleTransfer } from './transfer'

// Access tokens are short, so a deleted grant stops working within the hour; refresh tokens keep a
// connection working without signing in every hour. Removing someone from the Access policy stops
// only new sign-ins: their refresh tokens keep working until their grants are deleted (README)
const ACCESS_TOKEN_TTL = 60 * 60
const REFRESH_TOKEN_TTL = 30 * 24 * 60 * 60

export type McpEnv = Env & {
  MCP_HOST: string
  DROP_ORIGIN: string
  OAUTH_KV: KVNamespace
}

type WaitUntil = { waitUntil(promise: Promise<unknown>): void }

// Who the MCP tools' requests to the admin API are made as: the OAuth client with its scopes. It is
// never the admin, so it is never the admin on the public side either
const oauthAuth = (scopes: Scope[]): AuthProvider => ({
  guardApi: async () => ({ kind: 'oauth', scopes }),
  apiSessionExpiry: async () => Math.floor(Date.now() / 1000),
  adminSessionExpiry: async () => null,
})

export function mcpContext(req: Request, env: McpEnv, ctx: WaitUntil, scopes: Scope[]): McpContext {
  const backend = workersBackend(env, ctx)
  return {
    backend,
    client: inProcessClient(backend, oauthAuth(scopes), env.DROP_ORIGIN),
    scopes,
    origin: new URL(req.url).origin,
    siteUrl: (id) => `${env.DROP_ORIGIN}/p/${id}`,
    dropOrigin: env.DROP_ORIGIN,
  }
}

const providers = new Map<string, OAuthProvider<McpEnv>>()

// Built once per isolate and origin; env comes with each request
export function mcpProvider(origin: string): OAuthProvider<McpEnv> {
  let provider = providers.get(origin)
  if (provider) return provider
  provider = new OAuthProvider<McpEnv>({
    apiRoute: '/mcp',
    apiHandler: {
      fetch: (req: Request, env: McpEnv, ctx: WaitUntil & { props: McpProps; auth: McpAuth }) =>
        handleMcp(req, mcpContext(req, env, ctx, mcpPrincipalScopes(ctx.auth.scope)), ctx.auth),
    } as never,
    defaultHandler: {
      fetch: (req: Request, env: McpEnv, ctx: WaitUntil) => {
        const path = new URL(req.url).pathname
        const transfer = path.match(/^\/transfer\/([^/]+)$/)
        // A one-time URL does what its ticket says, as an MCP client with read and write
        if (transfer?.[1]) {
          return handleTransfer(req, transfer[1], mcpContext(req, env, ctx, ['read', 'write']))
        }
        if (path === '/authorize') {
          return handleAuthorize(req, env as never, ctx)
        }
        return new Response('not found', { status: 404 })
      },
    } as never,
    authorizeEndpoint: '/authorize',
    tokenEndpoint: '/token',
    // No clientRegistrationEndpoint: clients register only through CIMD
    clientIdMetadataDocumentEnabled: true,
    // No last-good copy in KV: it is written on every fresh fetch, and anyone can make the server
    // fetch a document of their own, so it would be an unauthenticated KV write
    clientIdMetadataDocumentFallback: false,
    scopesSupported: MCP_SCOPES,
    resourceMetadata: {
      resource: `${origin}/mcp`,
      authorization_servers: [origin],
      resource_name: 'drop',
    },
    accessTokenTTL: ACCESS_TOKEN_TTL,
    refreshTokenTTL: REFRESH_TOKEN_TTL,
  })
  providers.set(origin, provider)
  return provider
}

const invalidClient = () =>
  new Response(JSON.stringify({ error: 'invalid_client' }), {
    status: 401,
    headers: { 'Content-Type': 'application/json' },
  })

// The token endpoint is open to anyone, so it is checked before the provider sees it: the provider
// writes to KV for a client assertion it can verify (its replay marker) and deletes from KV when a
// metadata document answers 410, both before it looks at the code or refresh token. Clients
// register only through CIMD and authenticate with "none", so a client assertion or HTTP Basic is
// refused, and only clients a signed-in person has authorized are passed on
export async function screenTokenRequest(
  req: Request,
  env: Env,
  ctx: WaitUntil,
): Promise<Response | null> {
  if (new URL(req.url).pathname !== '/token' || req.method !== 'POST') return null
  if (req.headers.get('Authorization')) return invalidClient()
  let form: FormData
  try {
    form = await req.clone().formData()
  } catch {
    return invalidClient()
  }
  if (form.has('client_assertion') || form.has('client_assertion_type')) return invalidClient()
  const clientId = form.get('client_id')
  if (typeof clientId !== 'string' || !clientId) return invalidClient()
  const [known] = await workersBackend(env, ctx)
    .db.orm.select({ id: mcpClients.clientId })
    .from(mcpClients)
    .where(eq(mcpClients.clientId, clientId))
  return known ? null : invalidClient()
}

// The provider deletes its copy of a client metadata document whenever the document answers 410,
// before it checks the code or refresh token, so a request naming an authorized client whose
// document was withdrawn would delete from KV without authentication. No copy is kept
// (clientIdMetadataDocumentFallback: false), so those deletes are dropped. The prefix is the
// library's (CIMD_LAST_GOOD_KEY_PREFIX in 1.4.0, pinned in package.json); check it again when
// upgrading the library
export const CIMD_COPY_PREFIX = 'cimd:'

export function guardKv(kv: KVNamespace): KVNamespace {
  return new Proxy(kv, {
    get(target, prop) {
      if (prop === 'delete') {
        return (key: string) =>
          key.startsWith(CIMD_COPY_PREFIX) ? Promise.resolve() : target.delete(key)
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}

// Whether MCP is set up. Without every setting the MCP host is not served at all. Access is not
// required in local development, where /authorize has no Access in front of it
export function mcpConfigured(env: Env): env is McpEnv {
  const access =
    env.ENVIRONMENT === 'development' || Boolean(env.ACCESS_TEAM_DOMAIN && env.ACCESS_MCP_AUD)
  return Boolean(env.MCP_HOST && env.DROP_ORIGIN && env.OAUTH_KV && access)
}

const isLoopback = (host: string) =>
  host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host.endsWith('.localhost')

export async function handleMcpHost(req: Request, env: Env, ctx: WaitUntil): Promise<Response> {
  if (!mcpConfigured(env)) return new Response('MCP is not configured', { status: 503 })
  // The OAuth metadata names this origin, and the OAuth library refuses an http one except on a
  // loopback host. A plain-http request (a scanner, a mistyped URL) is sent to https instead of
  // failing there with a 500
  const url = new URL(req.url)
  if (url.protocol === 'http:' && !isLoopback(url.hostname)) {
    url.protocol = 'https:'
    return Response.redirect(url.toString(), 308)
  }
  const guarded: McpEnv = { ...env, OAUTH_KV: guardKv(env.OAUTH_KV) }
  return (
    (await screenTokenRequest(req, env, ctx)) ??
    mcpProvider(new URL(req.url).origin).fetch(req, guarded, ctx as ExecutionContext)
  )
}
