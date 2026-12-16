// The endpoint behind the one-time URLs (ADR-022): POST sends files that create a Site or make a new
// version of one, GET fetches a version's files. The URL is the request's only credential, so the
// checks that need no ticket come first, then the ticket is used up, then the work is done through
// the admin API like any change (inProcessClient), so the same checks and limits apply.

import type { SiteMeta } from '../../shared/api'
import { ApiError, type Client, StaleBaseError } from '../../shared/client'
import { isJunk, pickEntry } from '../../shared/files'
import { sendTree, type UploadFile } from '../../shared/upload'
import type { Backend } from '../backend/types'
import { ArchiveError, type ArchiveLimits, looksLikeArchive, readArchive } from '../lib/tar'
import { redeemTicket } from './tickets'

// What one request can unpack, hash and store, or read and pack, within Workers Free (CPU time per
// request, calls to R2 and D1 per request). Smaller than a Site's own limits (shared/files.ts), so a
// large Site made in the admin app may be out of reach of the MCP server; that is said plainly
export const TRANSFER_LIMITS: ArchiveLimits = { files: 200, totalBytes: 10 * 1024 * 1024 }
// A gzipped tar is at most a little larger than its content, even when nothing compresses
const MAX_BODY = TRANSFER_LIMITS.totalBytes + 1024 * 1024

const json = (body: unknown, status: number) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' },
  })

// Hidden files and directories (.git, .DS_Store, macOS's ._ files) and macOS junk are not part of a
// Site
const skipped = (path: string) => path.split('/').some((s) => s.startsWith('.')) || isJunk(path)
const isHtml = (path: string) => /\.html?$/i.test(path)

// Browsers mark their requests; curl and the AI clients' HTTP tools do not. A web page must not be
// able to spend or use a URL it learned
const fromBrowser = (req: Request) =>
  req.headers.get('Origin') !== null || req.headers.get('Sec-Fetch-Site') !== null

export interface TransferContext {
  backend: Backend
  client: Client
  siteUrl(id: string): string
}

const describe = (site: SiteMeta, ctx: TransferContext) => ({
  id: site.id,
  name: site.sourceName,
  title: site.title,
  version: site.version,
  url: ctx.siteUrl(site.id),
})

export async function handleTransfer(
  req: Request,
  token: string,
  ctx: TransferContext,
): Promise<Response> {
  if (req.method !== 'POST' && req.method !== 'GET')
    return json({ error: 'method not allowed' }, 405)
  if (fromBrowser(req)) return json({ error: 'requests from web pages are not accepted' }, 403)
  if (req.method === 'POST') {
    // The size is checked before the ticket is used and before the body is read
    const length = Number(req.headers.get('Content-Length'))
    if (!req.headers.get('Content-Length') || !Number.isSafeInteger(length)) {
      return json({ error: 'Content-Length is required' }, 411)
    }
    if (length > MAX_BODY) {
      return json(
        { error: `the body is larger than ${MAX_BODY} bytes, the most this URL takes` },
        413,
      )
    }
    // The body is the file itself. A multipart form (curl -F) would otherwise be stored as the page,
    // its boundary and part headers included, and look like a success
    if (/^multipart\//i.test(req.headers.get('Content-Type') ?? '')) {
      return json(
        {
          error:
            'send the file itself as the body (curl --data-binary @<file>), not a multipart form (curl -F); this URL is still unused',
        },
        415,
      )
    }
  }

  const ticket = await redeemTicket(ctx.backend, token)
  if (!ticket) return json({ error: 'this URL has expired or was used; ask for a new one' }, 404)

  try {
    if (ticket.kind === 'download') {
      if (req.method !== 'GET') return json({ error: 'this URL is for GET' }, 405)
      const body = await ctx.client.readVersionArchive(ticket.siteId, ticket.version)
      return new Response(body, {
        headers: {
          'Content-Type': 'application/gzip',
          'Content-Disposition': 'attachment; filename="site.tar.gz"',
          'Cache-Control': 'no-store',
          'X-Drop-Version': String(ticket.version),
        },
      })
    }

    if (req.method !== 'POST') return json({ error: 'this URL is for POST' }, 405)
    const bytes = new Uint8Array(await req.arrayBuffer())
    if (bytes.length > MAX_BODY)
      return json({ error: `the body is larger than ${MAX_BODY} bytes` }, 413)

    if (!looksLikeArchive(bytes)) {
      // One HTML file: a one-page Site, or a new Entry with the other files kept
      const file = new File([bytes], 'index.html', { type: 'text/html' })
      const site =
        ticket.kind === 'create'
          ? await ctx.client.createSite(file, {
              sourceName: ticket.sourceName,
              ...(ticket.folderId ? { folderId: ticket.folderId } : {}),
            })
          : await ctx.client.replaceEntry(ticket.siteId, file, ticket.base)
      return json(describe(site, ctx), ticket.kind === 'create' ? 201 : 200)
    }

    const files: UploadFile[] = (await readArchive(bytes, TRANSFER_LIMITS))
      .filter((f) => !skipped(f.path))
      .map((f) => ({ path: f.path, file: new Blob([f.bytes]) }))
    const pages = files.map((f) => f.path).filter(isHtml)
    let entry = pickEntry(pages)
    if (ticket.kind === 'upload') {
      // A new version keeps the Site's Entry when the files still have it
      const current = await ctx.client.getFiles(ticket.siteId)
      if (pages.includes(current.entry)) entry = current.entry
    }
    if (!entry) {
      return json(
        {
          error:
            'cannot tell which page to open: put index.html at the top of the archive, or send only one HTML file',
        },
        400,
      )
    }
    const site =
      ticket.kind === 'create'
        ? await sendTree(
            ctx.client,
            {
              create: {
                sourceName: ticket.sourceName,
                ...(ticket.folderId ? { folderId: ticket.folderId } : {}),
              },
            },
            entry,
            files,
          )
        : await sendTree(ctx.client, { siteId: ticket.siteId, base: ticket.base }, entry, files)
    return json(describe(site, ctx), ticket.kind === 'create' ? 201 : 200)
  } catch (e) {
    if (e instanceof StaleBaseError) {
      return json(
        {
          error: `the Site has a newer version than ${ticket.kind === 'upload' ? ticket.base : 'the base'}; download it again and redo the change`,
        },
        409,
      )
    }
    if (e instanceof ApiError) return json({ error: e.message }, e.status)
    if (e instanceof ArchiveError) return json({ error: e.message }, 400)
    // sendTree refuses a tree that breaks a Site's rules before sending anything
    if (e instanceof Error && ticket.kind !== 'download') return json({ error: e.message }, 400)
    throw e
  }
}
