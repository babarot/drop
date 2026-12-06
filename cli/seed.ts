// drop serve --seed <dir>: make a Site from each HTML file and each subdirectory of dir, to try a
// change against real content (mise run preview --dir). The Sites are created through the admin API,
// in process, as the admin; nothing is written into dir.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { Hono } from 'hono'
import { createClient } from '../shared/client'
import { isJunk, pickEntry } from '../shared/files'
import { sendTree, type UploadFile } from '../shared/upload'
import { app } from '../src/app'
import type { Backend, DropEnv } from '../src/backend/types'
import { developmentAuth } from '../src/middleware/admin'

const isHtml = (path: string) => /\.html?$/i.test(path)
// Hidden files and directories (.git, .DS_Store) and macOS junk are not part of a Site
const skipped = (rel: string) => rel.split('/').some((s) => s.startsWith('.')) || isJunk(rel)

function readTree(root: string): UploadFile[] {
  const files: UploadFile[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      const rel = relative(root, full).split(sep).join('/')
      if (skipped(rel)) continue
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) files.push({ path: rel, file: new File([readFileSync(full)], e.name) })
    }
  }
  walk(root)
  return files
}

// Returns how many Sites were made, and reports each entry it skipped
export async function seedSites(
  backend: Backend,
  dir: string,
  warn: (line: string) => void,
): Promise<number> {
  // An app of its own that is always the admin. It is never served: only this function calls it
  const admin = new Hono<DropEnv>()
  admin.use('*', async (c, next) => {
    c.set('backend', { ...backend, auth: developmentAuth })
    await next()
  })
  admin.route('/', app)
  const client = createClient({
    baseUrl: 'http://127.0.0.1',
    // The API requires Content-Length on uploads, which a real fetch adds and app.request does not
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const req =
        input instanceof Request ? new Request(input, init) : new Request(String(input), init)
      if (req.body === null) return admin.request(req)
      const body = await req.arrayBuffer()
      const headers = new Headers(req.headers)
      headers.set('Content-Length', String(body.byteLength))
      return admin.request(new Request(req.url, { method: req.method, headers, body }))
    }) as typeof fetch,
  })

  let created = 0
  for (const name of readdirSync(dir).sort()) {
    const path = join(dir, name)
    if (name.startsWith('.')) continue
    try {
      if (statSync(path).isDirectory()) {
        const files = readTree(path)
        const entry = pickEntry(files.map((f) => f.path).filter(isHtml))
        if (!entry) throw new Error('cannot tell which page is the entry')
        await sendTree(client, { create: { sourceName: name } }, entry, files)
      } else if (isHtml(name)) {
        await client.createSite(new File([readFileSync(path)], name))
      } else {
        continue
      }
      created++
    } catch (e) {
      warn(`skipped ${name}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  return created
}
