// The shared app (the full set of routes). Each runtime's entry point (src/index.ts and others)
// puts the Backend on c.var.backend and then hands requests to this

import { Hono } from 'hono'
import themingGuide from '../docs/theming.md'
import type { DropContext, DropEnv } from './backend/types'
import { requireAdmin } from './middleware/admin'
import { csrfGuard } from './middleware/csrf'
import { api } from './routes/api'
import { auth } from './routes/auth'
import { view } from './routes/view'

export const app = new Hono<DropEnv>()

// The token exchange of the browser login takes no credential (ADR-017). It is registered before the
// admin's gatekeeper so that the gatekeeper never runs for it; it still needs the CSRF header
app.use('/api/auth/token', csrfGuard)
app.route('/api/auth', auth)

// Protected namespace: only the admin (src/middleware/admin.ts)
app.use('/api/*', csrfGuard, requireAdmin)
app.route('/api', api)

// Browser login with drop's own token. Development and test have no login page and go to /sites
app.get('/login', async (c) => {
  const auth = c.var.backend.auth
  return auth.loginPage ? auth.loginPage(c) : c.redirect('/sites', 302)
})
app.post('/login', async (c) => {
  const auth = c.var.backend.auth
  return auth.loginSubmit ? auth.loginSubmit(c) : c.notFound()
})
app.post('/logout', async (c) => {
  const auth = c.var.backend.auth
  return auth.logout ? auth.logout(c) : c.notFound()
})

// Public namespace: anyone who knows the URL (private sites are 404)
app.route('/p', view)

// Public document: the theming convention for uploaded HTML (docs/theming.md is the source of
// truth as is). Meant to be handed to AI tools as "generate HTML following the convention at
// this URL"
app.get('/llms.txt', (c) => {
  c.header('Cache-Control', 'public, max-age=3600')
  return c.text(themingGuide)
})

// The root goes to the admin UI, which sends a signed-out browser to /login
app.get('/', (c) => c.redirect('/sites'))

// Admin SPA: assets are served asset-first (they hold no data; the data is behind /api), and only
// SPA routes fall back to index.html through the Worker.
// COOP blocks renavigation through the window handle from a popup that escaped the sandbox
// (see shared/security.ts)
async function serveAppShell(c: DropContext): Promise<Response> {
  const url = new URL(c.req.url)
  url.pathname = '/sites/index.html'
  const res = await c.var.backend.assets.fetch(new Request(url.toString()))
  const withCoop = new Response(res.body, res)
  withCoop.headers.set('Cross-Origin-Opener-Policy', 'same-origin')
  return withCoop
}
app.get('/sites', serveAppShell)
app.get('/sites/*', serveAppShell)
