// Client tokens and the one-time codes of the browser login (ADR-017). Only SHA-256 hashes of
// tokens and codes are stored, so a copy of the database gives no way in.

import { and, desc, eq, gt, isNull, lt } from 'drizzle-orm'
import { SCOPES, type Scope, type TokenMeta } from '../../shared/api'
import type { Backend, DropContext, Principal } from '../backend/types'
import { authCodes, type TokenRow, tokens } from '../db/schema'
import { sha256Hex } from './tree'

// How long an approval waits for the client to trade its code. The client is already waiting on
// 127.0.0.1 when the browser is sent there, so this only has to cover that hop
const CODE_TTL_MS = 5 * 60 * 1000
// last_used_at is written at most this often per token, so a busy client does not write on every
// request
const TOUCH_INTERVAL_MS = 60 * 60 * 1000

const encoder = new TextEncoder()

// 32 random bytes, base64url without padding
export function randomSecret(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32))
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

export const hashSecret = (secret: string) =>
  sha256Hex(encoder.encode(secret) as Uint8Array<ArrayBuffer>)

const parseScopes = (raw: string): Scope[] => SCOPES.filter((s) => raw.split(' ').includes(s))

export const toTokenMeta = (row: TokenRow): TokenMeta => ({
  id: row.id,
  name: row.name,
  scopes: parseScopes(row.scopes),
  createdAt: row.createdAt,
  lastUsedAt: row.lastUsedAt,
})

// Make a token and store its hash. The token itself is returned once and never stored
export async function createToken(
  backend: Backend,
  init: { name: string; scopes: Scope[] },
): Promise<{ token: string; row: TokenRow }> {
  const token = randomSecret()
  const row: TokenRow = {
    id: crypto.randomUUID(),
    name: init.name,
    tokenHash: await hashSecret(token),
    scopes: init.scopes.join(' '),
    createdAt: new Date().toISOString(),
    lastUsedAt: null,
  }
  await backend.db.orm.insert(tokens).values(row)
  return { token, row }
}

// The token a Bearer header carries, or null if it is unknown or revoked
export async function findToken(
  backend: Backend,
  token: string,
): Promise<{ id: string; scopes: Scope[] } | null> {
  const db = backend.db.orm
  const [row] = await db
    .select()
    .from(tokens)
    .where(eq(tokens.tokenHash, await hashSecret(token)))
  if (!row) return null
  const now = Date.now()
  if (row.lastUsedAt === null || now - Date.parse(row.lastUsedAt) > TOUCH_INTERVAL_MS) {
    // Best effort: a failed write must not refuse the request
    backend.defer(
      db
        .update(tokens)
        .set({ lastUsedAt: new Date(now).toISOString() })
        .where(eq(tokens.id, row.id))
        .then(() => {}),
    )
  }
  return { id: row.id, scopes: parseScopes(row.scopes) }
}

export async function listTokens(backend: Backend): Promise<TokenMeta[]> {
  const rows = await backend.db.orm.select().from(tokens).orderBy(desc(tokens.createdAt))
  return rows.map(toTokenMeta)
}

// Revoke a token. false if there was none
export async function deleteToken(backend: Backend, id: string): Promise<boolean> {
  const rows = await backend.db.orm.delete(tokens).where(eq(tokens.id, id)).returning()
  return rows.length > 0
}

// The admin's approval: store a one-time code bound to the client's challenge, and return the code
export async function createAuthCode(
  backend: Backend,
  init: { challenge: string; name: string; scopes: Scope[] },
): Promise<string> {
  const code = randomSecret()
  // Codes past their expiry, used or not, are of no use: clear them here so the table stays small
  await backend.db.orm.delete(authCodes).where(lt(authCodes.expiresAt, new Date().toISOString()))
  await backend.db.orm.insert(authCodes).values({
    codeHash: await hashSecret(code),
    challenge: init.challenge,
    name: init.name,
    scopes: init.scopes.join(' '),
    expiresAt: new Date(Date.now() + CODE_TTL_MS).toISOString(),
    usedAt: null,
  })
  return code
}

// For equal lengths, the comparison takes the same time wherever the strings differ
function sameText(a: string, b: string): boolean {
  if (a.length !== b.length) return false
  let diff = 0
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i)
  return diff === 0
}

// The client's exchange. The code is used up first, in one statement, so it works once whatever
// happens next; then the verifier must match the challenge the approval stored. Each approval
// gives at most one token, so a caller without a credential cannot add rows of its own
export async function exchangeAuthCode(
  backend: Backend,
  code: string,
  verifier: string,
): Promise<{ token: string; row: TokenRow } | null> {
  const nowIso = new Date().toISOString()
  const [used] = await backend.db.orm
    .update(authCodes)
    .set({ usedAt: nowIso })
    .where(
      and(
        eq(authCodes.codeHash, await hashSecret(code)),
        isNull(authCodes.usedAt),
        gt(authCodes.expiresAt, nowIso),
      ),
    )
    .returning()
  if (!used) return null
  if (!sameText(await hashSecret(verifier), used.challenge)) return null
  return createToken(backend, { name: used.name, scopes: parseScopes(used.scopes) })
}

// The principal of a request with Authorization: Bearer <client token>. undefined when there is no
// Bearer header, null when the token is unknown or revoked
export async function bearerPrincipal(c: DropContext): Promise<Principal | null | undefined> {
  const header = c.req.header('Authorization')
  if (header === undefined || !header.startsWith('Bearer ')) return undefined
  const found = await findToken(c.var.backend, header.slice('Bearer '.length).trim())
  return found ? { kind: 'token', id: found.id, scopes: found.scopes } : null
}
