// The admin app's use of the API client (shared/client.ts): the page's own origin, its cookies, and
// /login when the session is gone (drop serve shows how to sign in there; elsewhere /login goes back
// to /sites through Cloudflare Access). What is particular to the admin app (how a Folder
// selection maps to a query, picking a free Source name) is here; the routes are in the client.

import type { SiteMeta } from '../../shared/api'
import { createClient } from '../../shared/client'
import type { FolderSelection } from './types'

export { ApiError, StaleBaseError } from '../../shared/client'

export const client = createClient({
  onUnauthorized() {
    // Read it from globalThis so it also type-checks under the test types (which lack the DOM)
    // and come back here after the login
    const loc = (
      globalThis as unknown as {
        location: { assign(url: string): void; pathname: string; search: string }
      }
    ).location
    loc.assign(`/login?next=${encodeURIComponent(loc.pathname + loc.search)}`)
  },
})

export const listSites = (q: string, folder: FolderSelection = null) =>
  client.listAllSites({ q, ...(folder === null ? {} : { folder }) })

export const findSitesBySourceName = client.findSitesBySourceName

// The first Source name not taken by another Site: the name itself, then name-2, name-3 and so on.
// Source names are unique, so a new Site made from a dropped name that is already taken (the user
// chose "create new") gets the next free one (ADR-014)
export async function freeSourceName(name: string): Promise<string> {
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${name}-${n}`
    if ((await client.findSitesBySourceName(candidate)).length === 0) return candidate
  }
}

export const getSite = client.getSite

export const uploadSite = (file: File, folderId?: string, sourceName?: string): Promise<SiteMeta> =>
  client.createSite(file, {
    ...(folderId ? { folderId } : {}),
    ...(sourceName ? { sourceName } : {}),
  })

export const updateSite = client.updateSite
export const deleteSite = client.deleteSite
export const replaceSiteFile = client.replaceEntry
export const restoreSite = client.restore
export const fetchSiteFiles = client.getFiles
export const listVersions = client.listVersions
export const fetchVersionFiles = client.getVersionFiles
export const fetchVersionFile = client.readFileText
export const fetchVersionFileBytes = client.readFileBytes
export const downloadSite = client.downloadEntry
export const fetchHistoryBase = client.getHistoryBase

// The Entry URL for the preview sheet's iframe (for a private Site a signed token goes in the path)
export const fetchPreviewUrl = async (id: string) => (await client.getPreviewUrl(id)).url

// Root of the file tree (trailing /). Used to open a Page in a new tab (a Page cannot be opened
// with the admin cookie)
export const fetchFilesBase = async (id: string) => (await client.getPreviewUrl(id)).base

// Issue a share link that shows a private site for 10 minutes without publishing it.
// The value comes from the server, so callers must not touch the clipboard after this await
// (transient activation expires and Safari and others throw NotAllowedError)
export const fetchShareLink = client.getShareLink

export const listFolders = client.listFolders
export const createFolder = client.createFolder
export const updateFolder = client.updateFolder
export const deleteFolder = client.deleteFolder
