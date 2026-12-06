// The local side of the site commands: reading a file or a directory to send, writing a downloaded
// Site, and the marker that remembers which Site and Version a directory came from.

import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
  writeSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { isJunk } from '../shared/files'
import type { UploadFile } from '../shared/upload'

// The marker in a directory made by site download or site create: the Site it belongs to and the
// Version its files were based on, which site upload sends as base (ADR-018). It is hidden, so it is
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

// Write one downloaded file. The server's Paths are normalized, but what comes from a drop is not
// trusted with the user's files: a path that would land outside the directory is refused, and so is
// a symlink anywhere below the directory (an existing link could point the write elsewhere)
export function writeLocalFile(dir: string, path: string, bytes: Uint8Array): void {
  const root = resolve(dir)
  const target = resolve(root, path)
  if (!target.startsWith(root + sep)) throw new Error(`refusing to write outside ${dir}: ${path}`)
  // The directory itself is the user's choice; what is below it comes from the drop
  mkdirSync(root, { recursive: true })
  let at = root
  for (const segment of relative(root, dirname(target)).split(sep).filter(Boolean)) {
    at = join(at, segment)
    const st = lstatSync(at, { throwIfNoEntry: false })
    if (st === undefined) mkdirSync(at)
    else if (!st.isDirectory()) throw new Error(`refusing to write through ${at}: not a directory`)
  }
  // O_NOFOLLOW: a symlink in place of the file is refused rather than followed
  const fd = openSync(
    target,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o644,
  )
  try {
    writeSync(fd, bytes)
  } finally {
    closeSync(fd)
  }
}

// The directory site download makes when none is given: the Source name if it is a plain name,
// else the Site's id. A Source name comes from the drop and may hold / or .., which must not choose
// where files are written
export function defaultDownloadDir(sourceName: string, id: string): string {
  return /^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(sourceName) ? sourceName : id
}
