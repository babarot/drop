// drop serve --seed <dir>: make a Site from each HTML file and each subdirectory of dir, to try a
// change against real content (mise run preview --dir). The Sites are created through the admin API,
// in process, as the admin; nothing is written into dir.

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { isJunk, pickEntry } from '../shared/files'
import { sendTree, type UploadFile } from '../shared/upload'
import type { Backend } from '../src/backend/types'
import { inProcessClient } from '../src/lib/in-process-client'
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
  const client = inProcessClient(backend, developmentAuth)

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
