// Admin authentication on Workers: Cloudflare Access (ADR-021). drop holds no credential of its
// own; Access signs people (and service tokens its policy allows) in, and the Worker verifies
// Access's JWT again behind it.
//
// - /api/*: Access protects these paths and adds Cf-Access-Jwt-Assertion. The header is verified
//   here as well, so a custom domain attached before Access is set up stays closed
// - The public side (/p/:id): Access does not protect it and adds no header, so the admin is
//   recognized by verifying the CF_Authorization cookie. drop requires that cookie to be
//   SameSite=Strict and HttpOnly (ADR-009), which is a setting of the Access application
//
// Without a valid team domain and audience, nobody is the admin (fail closed).

import { getCookie } from 'hono/cookie'
import { createRemoteJWKSet, type JWTPayload, type JWTVerifyGetKey, jwtVerify } from 'jose'
import type { AuthProvider, DropContext } from './types'

// The keys that sign a team's Access tokens. Tests pass local keys instead
export type AccessKeys = (teamDomain: string) => JWTVerifyGetKey

const remoteKeySets = new Map<string, JWTVerifyGetKey>()

export const remoteAccessKeys: AccessKeys = (teamDomain) => {
  let keys = remoteKeySets.get(teamDomain)
  if (!keys) {
    keys = createRemoteJWKSet(new URL(`https://${teamDomain}/cdn-cgi/access/certs`))
    remoteKeySets.set(teamDomain, keys)
  }
  return keys
}

const TEAM_DOMAIN = /^[a-z0-9-]+\.cloudflareaccess\.com$/

export interface AccessConfig {
  teamDomain: string
  audience: string
}

// The claims of a valid Access token of this application, else null
export async function verifyAccessClaims(
  token: string,
  config: AccessConfig,
  keys: AccessKeys = remoteAccessKeys,
): Promise<JWTPayload | null> {
  if (!TEAM_DOMAIN.test(config.teamDomain) || config.audience === '') return null
  try {
    const { payload } = await jwtVerify(token, keys(config.teamDomain), {
      issuer: `https://${config.teamDomain}`,
      audience: config.audience,
      algorithms: ['RS256'],
    })
    return payload
  } catch {
    return null
  }
}

// The token's expiry (Unix seconds) if it is a valid Access token of this application, else null
export async function verifyAccessToken(
  token: string,
  config: AccessConfig,
  keys: AccessKeys = remoteAccessKeys,
): Promise<number | null> {
  const payload = await verifyAccessClaims(token, config, keys)
  return typeof payload?.exp === 'number' ? payload.exp : null
}

// Nobody is the admin. Used when Access is not configured
export const lockedAuth: AuthProvider = {
  guardApi: async (c) => c.json({ error: 'Cloudflare Access is not configured' }, 503),
  apiSessionExpiry: async () => Math.floor(Date.now() / 1000),
  adminSessionExpiry: async () => null,
}

export function accessAuth(
  config: AccessConfig,
  keys: AccessKeys = remoteAccessKeys,
): AuthProvider {
  if (!TEAM_DOMAIN.test(config.teamDomain) || config.audience === '') return lockedAuth
  const fromHeader = (c: DropContext) => {
    const token = c.req.header('Cf-Access-Jwt-Assertion')
    return token === undefined ? Promise.resolve(null) : verifyAccessToken(token, config, keys)
  }
  return {
    async guardApi(c) {
      // Everyone Access lets through may do everything: a person, or a service token the policy
      // allows (scopes are for the MCP server's OAuth tokens)
      if ((await fromHeader(c)) === null) return c.json({ error: 'unauthorized' }, 401)
      return { kind: 'session' }
    },
    // The admin's View tokens last as long as the Access session (ADR-002)
    async apiSessionExpiry(c) {
      // This has passed guardApi; the fallback expires at once just in case
      return (await fromHeader(c)) ?? Math.floor(Date.now() / 1000)
    },
    // The decision rests on verifying the cookie, not on the cookie being there
    async adminSessionExpiry(c) {
      const token = getCookie(c, 'CF_Authorization')
      return token === undefined ? null : verifyAccessToken(token, config, keys)
    },
  }
}
