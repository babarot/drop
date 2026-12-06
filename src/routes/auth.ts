// The one admin API route that takes no credential (ADR-017): a client trades the one-time code
// from the admin's approval, with the verifier only it knows, for its token. It uses up a row the
// approval wrote and adds at most one token for it, so a caller without a credential cannot make
// rows of its own

import { Hono } from 'hono'
import { TokenExchangeRequest } from '../../shared/api'
import type { DropEnv } from '../backend/types'
import { exchangeAuthCode, toTokenMeta } from '../lib/client-tokens'
import { readBody } from './api/helpers'

export const auth = new Hono<DropEnv>()

auth.post('/token', async (c) => {
  c.header('Cache-Control', 'no-store')
  const body = await readBody(c, TokenExchangeRequest)
  if ('error' in body) return c.json({ error: body.error }, 400)
  const issued = await exchangeAuthCode(c.var.backend, body.data.code, body.data.verifier)
  // One answer for an unknown, used, expired or mismatched code
  if (!issued) return c.json({ error: 'invalid or expired code' }, 400)
  const meta = toTokenMeta(issued.row)
  return c.json({ token: issued.token, id: meta.id, name: meta.name, scopes: meta.scopes })
})
