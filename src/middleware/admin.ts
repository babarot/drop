import { getCookie } from 'hono/cookie'
import { createMiddleware } from 'hono/factory'
import type { AuthProvider, DropContext, DropEnv } from '../backend/types'
import { bearerPrincipal } from '../lib/client-tokens'

// Who the admin is, as the routes see it. The AuthProvider in the Backend decides it: drop's own
// token in production and drop serve (src/backend/token-auth.ts), and the two below in local
// development and tests.

// development and test have no admin session to follow, so assume a length for it
const LOCAL_SESSION_SECONDS = 60 * 60

const localSession = () => Math.floor(Date.now() / 1000) + LOCAL_SESSION_SECONDS

// Local development (wrangler dev). There is no login, so it is always the admin
export const developmentAuth: AuthProvider = {
  guardApi: async () => ({ kind: 'session' }),
  apiSessionExpiry: async () => localSession(),
  adminSessionExpiry: async () => localSession(),
}

// The cookie the tests send to be the admin on the public side
export const TEST_ADMIN_COOKIE = 'drop_test_admin'

// Tests. To reproduce both visitors and the admin, the public side treats "the test admin cookie
// exists" as the admin. On /api/*, a client token is checked as in production, so the scope tests
// run on both backends; without one, the request is the admin's session
export const testAuth: AuthProvider = {
  async guardApi(c) {
    const bearer = await bearerPrincipal(c)
    if (bearer === null) return c.json({ error: 'unauthorized' }, 401)
    return bearer ?? { kind: 'session' }
  },
  apiSessionExpiry: async () => localSession(),
  adminSessionExpiry: async (c) => (getCookie(c, TEST_ADMIN_COOKIE) ? localSession() : null),
}

// The gatekeeper for /api/*. Who passed is on c.var.principal for the scope checks
// (src/middleware/scope.ts)
export const requireAdmin = createMiddleware<DropEnv>(async (c, next) => {
  const result = await c.var.backend.auth.guardApi(c)
  if (result instanceof Response) return result
  c.set('principal', result)
  await next()
})

// On the public side (/p/:id), the admin's session expiry (Unix seconds). null if not the admin
export const adminSessionExpiry = (c: DropContext): Promise<number | null> =>
  c.var.backend.auth.adminSessionExpiry(c)

export async function isAdminViewer(c: DropContext): Promise<boolean> {
  return (await adminSessionExpiry(c)) !== null
}

// The session expiry (Unix seconds) of an /api/* request (after passing requireAdmin)
export const apiSessionExpiry = (c: DropContext): Promise<number> =>
  c.var.backend.auth.apiSessionExpiry(c)
