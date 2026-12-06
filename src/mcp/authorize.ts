// The authorization endpoint of the MCP server (ADR-022). A Cloudflare Access application of its own
// guards this path, so only people its policy allows reach it, and nothing here writes to KV before
// Access has let the request through. The Worker checks the Access token again, then shows its
// consent page every time; consent is never remembered.

import {
  AuthorizationError,
  CimdFetchError,
  type ConsentDescription,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider'
import { SCOPES } from '../../shared/api'
import { type AccessKeys, remoteAccessKeys, verifyAccessClaims } from '../backend/access-auth'
import type { Env } from '../backend/workers'
import { workersBackend } from '../backend/workers'
import { mcpClients } from '../db/schema'
import { redirectAllowed } from './redirects'

export type McpProps = { email: string }
// What an MCP client may do: everything the admin app can (ADR-023)
export const MCP_SCOPES: string[] = [...SCOPES]

const escapeHtml = (value: string) => value.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`)

function page(title: string, body: string, status = 200, headers = new Headers()): Response {
  headers.set('Content-Type', 'text/html; charset=utf-8')
  // No form-action: browsers apply it to the redirect that follows the form, and Allow redirects
  // to the client's own address (a loopback port), which 'self' would block
  headers.set(
    'Content-Security-Policy',
    "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
  )
  headers.set('Cache-Control', 'no-store')
  headers.set('Referrer-Policy', 'same-origin')
  return new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><meta name="robots" content="noindex"><title>${escapeHtml(title)}</title>
<style>body{font:15px/1.6 system-ui,sans-serif;max-width:520px;margin:48px auto;padding:0 16px;color:#111}
button{font:inherit;padding:6px 16px;border-radius:999px;border:1px solid #888;background:none;cursor:pointer}
button.ok{background:#111;color:#fff;border-color:#111}@media(prefers-color-scheme:dark){body{background:#0a0a0a;color:#ededed}button{color:#ededed}button.ok{background:#ededed;color:#0a0a0a;border-color:#ededed}}</style>
${body}`,
    { status, headers },
  )
}

function consentPage(email: string, d: ConsentDescription, handle: string): string {
  const name = escapeHtml(d.clientName)
  const publisher = d.clientDomain
    ? `Published by <strong>${escapeHtml(d.clientDomain)}</strong>.`
    : 'This app registered itself; its name is not verified.'
  return `<h1>Allow ${name} to use drop?</h1>
<p>${publisher} Access will be sent to <strong>${escapeHtml(d.redirectHost)}</strong>.</p>
${d.redirectIsLoopback ? '<p><strong>This sends access to an app on your computer.</strong></p>' : ''}
<p>If you did not just start connecting this app yourself, deny.</p>
<p>As ${escapeHtml(email)}, it will be able to do everything you can in drop:</p>
<ul><li>read every Site, private ones included</li>
<li>create Sites, send new versions and organize Folders</li>
<li>make Sites public or private, and issue share links that let anyone read a private Site</li>
<li><strong>delete Sites with all their versions, which cannot be undone</strong></li></ul>
<form method="post"><input type="hidden" name="handle" value="${escapeHtml(handle)}">
<button class="ok" name="decision" value="approve">Allow</button> <button name="decision" value="deny">Deny</button></form>`
}

// The email of the person Access let through, or null. Service tokens have no email and cannot
// authorize an MCP client. Local development (wrangler dev) has no Access in front of it
async function signedInEmail(req: Request, env: Env, keys: AccessKeys): Promise<string | null> {
  if (env.ENVIRONMENT === 'development') return 'dev@localhost'
  const token = req.headers.get('Cf-Access-Jwt-Assertion')
  if (!token || !env.ACCESS_MCP_AUD || !env.ACCESS_TEAM_DOMAIN) return null
  const claims = await verifyAccessClaims(
    token,
    { teamDomain: env.ACCESS_TEAM_DOMAIN, audience: env.ACCESS_MCP_AUD },
    keys,
  )
  return typeof claims?.email === 'string' && claims.email ? claims.email : null
}

export async function handleAuthorize(
  req: Request,
  env: Env & { OAUTH_PROVIDER: OAuthHelpers },
  ctx: { waitUntil(promise: Promise<unknown>): void },
  keys: AccessKeys = remoteAccessKeys,
): Promise<Response> {
  const email = await signedInEmail(req, env, keys)
  if (!email) return page('Not signed in', '<p>Sign in with Cloudflare Access first.</p>', 401)
  const oauth = env.OAUTH_PROVIDER
  try {
    if (req.method === 'GET') {
      const request = await oauth.parseAuthRequest(req)
      if (!redirectAllowed(request.redirectUri, env.MCP_REDIRECT_ALLOWLIST)) {
        return page(
          'Not allowed',
          "<p>This app's redirect URI is not allowed on this server.</p>",
          400,
        )
      }
      const details = await oauth.describeConsent(request)
      const consent = await oauth.beginConsent(request)
      return page(
        `Authorize ${details.clientName}`,
        consentPage(email, details, consent.handle),
        200,
        consent.headers,
      )
    }

    if (req.method === 'POST') {
      const form = await req.formData()
      const handle = String(form.get('handle'))
      if (form.get('decision') !== 'approve') {
        const denied = await oauth.denyConsent(req, handle)
        return new Response(null, { status: 302, headers: denied.headers })
      }
      const approved = await oauth.approveConsent(req, handle, { scope: MCP_SCOPES })
      const db = workersBackend(env, ctx).db.orm
      await db
        .insert(mcpClients)
        .values({ clientId: approved.request.clientId, authorizedAt: new Date().toISOString() })
        .onConflictDoUpdate({
          target: mcpClients.clientId,
          set: { authorizedAt: new Date().toISOString() },
        })
      const { redirectTo } = await oauth.completeAuthorization({
        request: approved.request,
        userId: email,
        metadata: {},
        scope: MCP_SCOPES,
        props: { email } satisfies McpProps,
      })
      approved.headers.set('Location', redirectTo)
      return new Response(null, { status: 302, headers: approved.headers })
    }

    return new Response('method not allowed', { status: 405 })
  } catch (error) {
    if (error instanceof AuthorizationError && error.redirectTo) {
      return Response.redirect(error.redirectTo, 302)
    }
    if (error instanceof AuthorizationError || error instanceof CimdFetchError) {
      const message =
        error instanceof AuthorizationError ? error.description : 'This app could not be verified.'
      return page(
        'Authorization failed',
        `<p>${escapeHtml(message ?? 'Authorization failed.')}</p>`,
        400,
      )
    }
    throw error
  }
}
