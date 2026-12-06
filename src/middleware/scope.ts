// What each admin API route requires of its caller (ADR-017). A browser session may do everything;
// a client token may do what its scopes allow. Every route declares one of these next to its
// definition, so a route without a declaration stands out in review.

import { createMiddleware } from 'hono/factory'
import type { Scope } from '../../shared/api'
import type { DropContext, DropEnv } from '../backend/types'

export function hasScope(c: DropContext, scope: Scope): boolean {
  const p = c.var.principal
  return p.kind === 'session' || p.scopes.includes(scope)
}

const forbidden = (c: DropContext, error: string) => c.json({ error }, 403)

// The route needs this scope
export const need = (scope: Scope) =>
  createMiddleware<DropEnv>(async (c, next) => {
    if (!hasScope(c, scope)) return forbidden(c, `this token lacks the ${scope} scope`)
    await next()
  })

// The route is for the admin's browser session only: managing tokens, approving a login, and the
// URLs with a View token that only the admin app's iframes use (a token holding read must not get
// a URL that outlives a share link)
export const sessionOnly = createMiddleware<DropEnv>(async (c, next) => {
  if (c.var.principal.kind !== 'session') return forbidden(c, 'only the admin app can do this')
  await next()
})
