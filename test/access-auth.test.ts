import { SELF } from 'cloudflare:test'
import { Hono } from 'hono'
import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT } from 'jose'
import { describe, expect, it } from 'vitest'
import { type AccessConfig, accessAuth } from '../src/backend/access-auth'
import type { AuthProvider, DropEnv } from '../src/backend/types'
import { authFor, type Env } from '../src/backend/workers'
import { isAdminViewer, requireAdmin } from '../src/middleware/admin'
import { testBackend } from './helpers'

// Admin authentication on Workers: Cloudflare Access's JWT, verified again in the Worker
// (src/backend/access-auth.ts). The keys are local, so nothing reaches Cloudflare

const config: AccessConfig = { teamDomain: 'team.cloudflareaccess.com', audience: 'drop-aud' }
const { publicKey, privateKey } = await generateKeyPair('RS256')
const jwk = { ...(await exportJWK(publicKey)), kid: 'k1', alg: 'RS256' }
const keys = () => createLocalJWKSet({ keys: [jwk] })

async function accessToken(
  opts: { key?: CryptoKey; audience?: string; issuer?: string; expiresIn?: string } = {},
): Promise<string> {
  return new SignJWT({ email: 'owner@example.com' })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(opts.issuer ?? `https://${config.teamDomain}`)
    .setAudience(opts.audience ?? config.audience)
    .setIssuedAt()
    .setExpirationTime(opts.expiresIn ?? '1h')
    .sign(opts.key ?? privateKey)
}

// A small app carrying only the given auth: the /api gatekeeper and the public side's admin check
function guarded(auth: AuthProvider) {
  const app = new Hono<DropEnv>()
  app.use('*', async (c, next) => {
    c.set('backend', { ...testBackend(), auth })
    await next()
  })
  app.use('/api/*', requireAdmin)
  app.get('/api/ping', (c) => c.json(c.var.principal))
  app.get('/p/x', async (c) => c.text((await isAdminViewer(c)) ? 'admin' : 'visitor'))
  return (path: string, headers: Record<string, string> = {}) =>
    app.fetch(new Request(`https://drop.test${path}`, { headers }))
}

const header = (token: string) => ({ 'Cf-Access-Jwt-Assertion': token })

describe('Access on /api', () => {
  const fetch = guarded(accessAuth(config, keys))

  it('lets a valid token through as the admin', async () => {
    const res = await fetch('/api/ping', header(await accessToken()))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ kind: 'session' })
  })

  it('refuses no token, another key, another application, another team and an expired token', async () => {
    const { privateKey: other } = await generateKeyPair('RS256')
    expect((await fetch('/api/ping')).status).toBe(401)
    for (const token of [
      await accessToken({ key: other }),
      await accessToken({ audience: 'another-application' }),
      await accessToken({ issuer: 'https://other.cloudflareaccess.com' }),
      await accessToken({ expiresIn: '-1m' }),
      'not-a-jwt',
    ]) {
      expect((await fetch('/api/ping', header(token))).status).toBe(401)
    }
  })

  it('does not take the token from the cookie on /api', async () => {
    const res = await fetch('/api/ping', { Cookie: `CF_Authorization=${await accessToken()}` })
    expect(res.status).toBe(401)
  })
})

describe('Access on the public side', () => {
  const fetch = guarded(accessAuth(config, keys))

  it('recognizes the admin by a valid CF_Authorization cookie only', async () => {
    const cookie = (token: string) => ({ Cookie: `CF_Authorization=${token}` })
    expect(await (await fetch('/p/x', cookie(await accessToken()))).text()).toBe('admin')
    expect(await (await fetch('/p/x')).text()).toBe('visitor')
    expect(await (await fetch('/p/x', cookie('forged'))).text()).toBe('visitor')
    const expired = await accessToken({ expiresIn: '-1m' })
    expect(await (await fetch('/p/x', cookie(expired))).text()).toBe('visitor')
    // The header is only on paths Access protects; on /p/ it is not trusted
    expect(await (await fetch('/p/x', header(await accessToken()))).text()).toBe('visitor')
  })
})

describe('choosing the admin authentication', () => {
  it('locks everyone out when Access is not configured', async () => {
    const token = await accessToken()
    for (const env of [
      {},
      { ACCESS_TEAM_DOMAIN: config.teamDomain },
      { ACCESS_AUD: config.audience },
      { ACCESS_TEAM_DOMAIN: 'evil.example', ACCESS_AUD: config.audience },
    ]) {
      const fetch = guarded(authFor(env as Env))
      expect((await fetch('/api/ping', header(token))).status, JSON.stringify(env)).toBe(503)
      expect(await (await fetch('/p/x', { Cookie: `CF_Authorization=${token}` })).text()).toBe(
        'visitor',
      )
    }
  })

  it('keeps development and test ahead of Access', async () => {
    expect(
      (await guarded(authFor({ ENVIRONMENT: 'development' } as Env))('/api/ping')).status,
    ).toBe(200)
    expect((await guarded(authFor({ ENVIRONMENT: 'test' } as Env))('/api/ping')).status).toBe(200)
  })

  it('sends /login to /sites, where Access signs the browser in', async () => {
    const res = await SELF.fetch('https://drop.test/login', { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/sites')
    expect(
      (await SELF.fetch('https://drop.test/login', { method: 'POST', redirect: 'manual' })).status,
    ).toBe(404)
  })
})
