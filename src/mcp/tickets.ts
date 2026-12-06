// One-time URLs (ADR-022). A tool issues one; the AI client then sends or fetches files with an
// ordinary HTTP request to it. The token is random and only its SHA-256 is stored, so reading the
// table does not give out usable URLs. What the URL does (create a Site, make a new version of one
// on a base, or fetch a version) is fixed when it is issued.

import { and, eq, gt, isNull, lt } from 'drizzle-orm'
import type { Backend } from '../backend/types'
import { type TransferTicketRow, transferTickets } from '../db/schema'

// Short, since the URL is the only credential of the request that uses it
export const TICKET_LIFETIME_MS = 10 * 60 * 1000
// Rows are kept a while after they expire, then removed when a new ticket is issued
const KEEP_EXPIRED_MS = 24 * 60 * 60 * 1000

export type Ticket =
  | { kind: 'create'; sourceName: string; folderId: string | null }
  | { kind: 'upload'; siteId: string; base: number }
  | { kind: 'download'; siteId: string; version: number }

const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/

function base64url(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replace(/=+$/, '')
}

async function hash(token: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(token))
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
}

export async function issueTicket(
  backend: Backend,
  ticket: Ticket,
  now = new Date(),
): Promise<string> {
  const token = base64url(crypto.getRandomValues(new Uint8Array(32)))
  const db = backend.db.orm
  await backend.db.atomic([
    db
      .delete(transferTickets)
      .where(
        lt(transferTickets.expiresAt, new Date(now.getTime() - KEEP_EXPIRED_MS).toISOString()),
      ),
    db.insert(transferTickets).values({
      idHash: await hash(token),
      kind: ticket.kind,
      siteId: 'siteId' in ticket ? ticket.siteId : null,
      version:
        ticket.kind === 'upload' ? ticket.base : ticket.kind === 'download' ? ticket.version : null,
      sourceName: ticket.kind === 'create' ? ticket.sourceName : null,
      folderId: ticket.kind === 'create' ? ticket.folderId : null,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + TICKET_LIFETIME_MS).toISOString(),
    }),
  ])
  return token
}

function toTicket(row: TransferTicketRow): Ticket | null {
  if (row.kind === 'create' && row.sourceName !== null) {
    return { kind: 'create', sourceName: row.sourceName, folderId: row.folderId }
  }
  if (row.siteId === null || row.version === null) return null
  return row.kind === 'upload'
    ? { kind: 'upload', siteId: row.siteId, base: row.version }
    : { kind: 'download', siteId: row.siteId, version: row.version }
}

// Marks the ticket used and returns it, or null when it does not exist, has expired or was used.
// Marking and checking are one statement, so two requests with the same token cannot both pass. A
// ticket is used up even when what it was for then fails
export async function redeemTicket(
  backend: Backend,
  token: string,
  now = new Date(),
): Promise<Ticket | null> {
  if (!TOKEN_RE.test(token)) return null
  const at = now.toISOString()
  const [row] = await backend.db.orm
    .update(transferTickets)
    .set({ usedAt: at })
    .where(
      and(
        eq(transferTickets.idHash, await hash(token)),
        isNull(transferTickets.usedAt),
        gt(transferTickets.expiresAt, at),
      ),
    )
    .returning()
  return row ? toTicket(row) : null
}
