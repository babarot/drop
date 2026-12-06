import { SELF } from 'cloudflare:test'
import { Hono } from 'hono'
import { describe, expect, it } from 'vitest'
import type { DropEnv } from '../src/backend/types'
import { authFor, type Env } from '../src/backend/workers'
import { requireAdmin } from '../src/middleware/admin'
import { testBackend } from './helpers'

// How admin authentication is chosen on Workers (authFor in src/backend/workers.ts): drop's own
// token, except in development and tests

const TOKEN = 'a'.repeat(40)
const SECRET = 'b'.repeat(40)

// A small app carrying only the chosen auth, to check the /api gatekeeper
function guarded(env: Partial<Env>) {
  const app = new Hono<DropEnv>()
  app.use('*', async (c, next) => {
    c.set('backend', { ...testBackend(), auth: authFor(env as Env) })
    await next()
  })
  app.use('/api/*', requireAdmin)
  app.get('/api/ping', (c) => c.text('ok'))
  return (headers: Record<string, string> = {}) =>
    app.fetch(new Request('https://drop.test/api/ping', { headers }))
}

describe('choosing the admin authentication', () => {
  it("uses drop's own token, which takes the admin token only at /login", async () => {
    const ping = guarded({ DROP_ADMIN_TOKEN: TOKEN, DROP_SESSION_SECRET: SECRET })
    expect((await ping()).status).toBe(401)
    expect((await ping({ Authorization: `Bearer ${TOKEN}` })).status).toBe(401)
    expect((await ping({ Authorization: 'Bearer wrong' })).status).toBe(401)
  })

  it('locks admins out when the secrets are missing or too short', async () => {
    for (const env of [
      {},
      { DROP_ADMIN_TOKEN: TOKEN },
      { DROP_ADMIN_TOKEN: 'short', DROP_SESSION_SECRET: SECRET },
      { DROP_ADMIN_TOKEN: TOKEN, DROP_SESSION_SECRET: 'short' },
    ]) {
      const ping = guarded(env)
      expect((await ping({ Authorization: `Bearer ${TOKEN}` })).status, JSON.stringify(env)).toBe(
        503,
      )
    }
  })

  it('keeps development and test ahead of the token', async () => {
    expect((await guarded({ ENVIRONMENT: 'development' })()).status).toBe(200)
    expect((await guarded({ ENVIRONMENT: 'test' })()).status).toBe(200)
  })

  it('sends GET /login to /sites when the authentication has no login form (tests)', async () => {
    const res = await SELF.fetch('https://drop.test/login', { redirect: 'manual' })
    expect(res.status).toBe(302)
    expect(res.headers.get('Location')).toBe('/sites')
    expect(
      (await SELF.fetch('https://drop.test/login', { method: 'POST', redirect: 'manual' })).status,
    ).toBe(404)
  })
})
