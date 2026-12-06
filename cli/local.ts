// The local side of the site commands: reading a file or a directory to send, writing a downloaded
// Site, and the marker that remembers which Site and Version a directory came from.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isJunk } from '../shared/files'
import type { UploadFile } from '../shared/upload'

// The marker in a directory made by site download or site create: the Site it belongs to and the
// Version its files were based on, which site edit sends as base (ADR-018). It is hidden, so it is
// never sent
export const MARKER = '.drop-site.json'

export interface Marker {
  url: string
  id: string
  version: number
}

export function readMarker(dir: string): Marker | null {
  const path = join(dir, MARKER)
  if (!existsSync(path)) return null
  const m = JSON.parse(readFileSync(path, 'utf8')) as Partial<Marker>
  if (typeof m.id !== 'string' || typeof m.version !== 'number' || typeof m.url !== 'string') {
    throw new Error(`${path} is not a drop marker`)
  }
  return m as Marker
}

export function writeMarker(dir: string, marker: Marker): void {
  writeFileSync(join(dir, MARKER), `${JSON.stringify(marker, null, 2)}\n`)
}

export type Local =
  | { kind: 'file'; path: string; file: File }
  | { kind: 'dir'; path: string; files: UploadFile[] }

// Hidden files and directories (.git, .DS_Store, the marker) and macOS junk are not part of a Site
const skipped = (rel: string) => rel.split('/').some((s) => s.startsWith('.')) || isJunk(rel)

export function readLocal(path: string): Local {
  const abs = resolve(path)
  if (!existsSync(abs)) throw new Error(`${path} does not exist`)
  if (statSync(abs).isFile()) {
    return { kind: 'file', path: abs, file: new File([readFileSync(abs)], basename(abs)) }
  }
  const files: UploadFile[] = []
  const walk = (dir: string) => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, e.name)
      const rel = relative(abs, full).split(sep).join('/')
      if (skipped(rel)) continue
      if (e.isDirectory()) walk(full)
      else if (e.isFile()) files.push({ path: rel, file: new File([readFileSync(full)], e.name) })
    }
  }
  walk(abs)
  return { kind: 'dir', path: abs, files }
}

// Write one downloaded file. The server's Paths are normalized, but a path that would land outside
// the directory is refused all the same
export function writeLocalFile(dir: string, path: string, bytes: Uint8Array): void {
  const root = resolve(dir)
  const target = resolve(root, path)
  if (!target.startsWith(root + sep)) throw new Error(`refusing to write outside ${dir}: ${path}`)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, bytes)
}
