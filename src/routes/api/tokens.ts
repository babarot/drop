// Client tokens and the browser login (ADR-017). Listing and revoking tokens and approving a login
// are for the admin's browser session only: a token that could do them could give itself more
// scopes

import { Hono } from 'hono'
import { ApproveRequest } from '../../../shared/api'
import type { DropEnv } from '../../backend/types'
import { createAuthCode, deleteToken, listTokens } from '../../lib/client-tokens'
import { sessionOnly } from '../../middleware/scope'
import { readBody } from './helpers'

export const tokenRoutes = new Hono<DropEnv>()

tokenRoutes.get('/tokens', sessionOnly, async (c) => {
  return c.json({ tokens: await listTokens(c.var.backend) })
})

tokenRoutes.delete('/tokens/:id', sessionOnly, async (c) => {
  if (!(await deleteToken(c.var.backend, c.req.param('id')))) {
    return c.json({ error: 'not found' }, 404)
  }
  return c.body(null, 204)
})

// The admin allows a client waiting on 127.0.0.1. The redirect goes only to the loopback address,
// built here from the port, so an approval page opened from someone else's link cannot send the
// code anywhere else
tokenRoutes.post('/auth/approve', sessionOnly, async (c) => {
  const body = await readBody(c, ApproveRequest)
  if ('error' in body) return c.json({ error: body.error }, 400)
  const { challenge, port, name, scopes } = body.data
  const code = await createAuthCode(c.var.backend, { challenge, name, scopes })
  c.header('Cache-Control', 'no-store')
  return c.json({ redirect: `http://127.0.0.1:${port}/callback?code=${encodeURIComponent(code)}` })
})
