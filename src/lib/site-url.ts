// A Site named by its drop URL (ADR-025). The URL is only read as text, never fetched, and only a
// URL on drop's own origin names a Site. A token in it (a share link's ?token=, /t/<token>/,
// /h/<token>/) is dropped: what may be read is decided by the caller's own access, as for an id

import { isUrlLike } from '../../shared/api'
import { decodeFilePath } from './delivery'
import { SITE_ID_RE } from './tree'

export interface SiteUrl {
  id: string
  // The file the URL points at, when it points at one
  path?: string
  // The version of a history preview URL
  version?: number
}

// null when ref is not a URL at all (an id or a Source name). A URL that does not name a Site of
// this drop is an error, never a Source name: a Source name cannot look like a URL
export function parseSiteUrl(ref: string, dropOrigin: string): SiteUrl | { error: string } | null {
  if (!isUrlLike(ref)) return null
  let url: URL
  try {
    url = new URL(ref.trim())
  } catch {
    return { error: `${ref} is not a valid URL` }
  }
  if (url.origin !== new URL(dropOrigin).origin) {
    return { error: `${ref} is not a drop URL; drop is at ${dropOrigin}` }
  }
  const notASite = { error: `${ref} does not point at a Site; a Site's URL starts with /p/<id>` }
  // The raw pathname, so that decodeFilePath decodes each segment once, as delivery does
  const m = url.pathname.match(/^\/p\/([^/]+)(?:\/(.*))?$/)
  const id = m?.[1]
  if (!m || !id || !SITE_ID_RE.test(id.toLowerCase())) return notASite
  const rest = m[2]
  if (rest === undefined || rest === '' || rest === 'source') return { id: id.toLowerCase() }

  const file = (raw: string, version?: number): SiteUrl | { error: string } => {
    const path = decodeFilePath(raw)
    if (path === null) return { error: `${ref} has a file path drop cannot read` }
    return { id: id.toLowerCase(), path, ...(version !== undefined ? { version } : {}) }
  }
  const f = rest.match(/^f(?:\/(.*))?$/)
  if (f) return file(f[1] ?? '')
  const t = rest.match(/^t\/[^/]+(?:\/(.*))?$/)
  if (t) return file(t[1] ?? '')
  const h = rest.match(/^h\/[^/]+\/([1-9]\d*)(?:\/(.*))?$/)
  if (h) return file(h[2] ?? '', Number(h[1]))
  return notASite
}
