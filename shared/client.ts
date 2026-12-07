// The client of the admin API. The admin app uses it in the browser, and scripts may use the same
// one, so each route is called from one place. What differs between them is passed in: where drop
// is (the admin app talks to its own origin), any headers (the admin app's cookies go along by
// themselves) and what to do when the request is refused as unauthenticated.
//
// Responses are typed with shared/api.ts but not validated: the server is the source of the shapes,
// and the admin app should not carry zod for it.

import type {
  FolderListResponse,
  FolderMeta,
  FolderOrder,
  HistoryBaseResponse,
  MissingObjectsResponse,
  PreviewUrlResponse,
  RestoreRequest,
  ShareLinkResponse,
  SiteFilesResponse,
  SiteListResponse,
  SiteMeta,
  SitePatch,
  SitesMove,
  SitesMoveResponse,
  TreeFile,
  TreePatch,
  TreePut,
  VersionFilesResponse,
  VersionListResponse,
} from './api'
import { encodePath } from './files'

export interface ClientOptions {
  // The origin of drop, without a trailing /. Empty for the page's own origin
  baseUrl?: string
  // Sent with every request
  headers?: Record<string, string>
  // Called on 401 before the error is thrown (the admin app goes to /login)
  onUnauthorized?: () => void
  fetch?: typeof fetch
}

// A request the server refused. message is the server's error, status its HTTP status
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
  }
}

// A change was based on a Version that is no longer the latest (409 from PUT or PATCH /tree)
export class StaleBaseError extends ApiError {}

// Which Sites to list. folder is a Folder id, or 'unfiled'
export interface SiteQuery {
  q?: string
  folder?: string
  published?: boolean
  limit?: number
  offset?: number
}

// The most Sites the server returns per call
const PAGE_SIZE = 100

export type Client = ReturnType<typeof createClient>

export function createClient(opts: ClientOptions = {}) {
  const base = opts.baseUrl ?? ''
  const doFetch = opts.fetch ?? fetch
  // X-Drop-Request is the custom header the /api CSRF defense requires of every client
  const headers = { 'X-Drop-Request': '1', ...opts.headers }

  async function request(path: string, init: RequestInit = {}): Promise<Response> {
    const res = await doFetch(`${base}/api${path}`, {
      ...init,
      headers: { ...headers, ...(init.headers as Record<string, string> | undefined) },
    })
    if (res.ok) return res
    if (res.status === 401) opts.onUnauthorized?.()
    const body = (await res.json().catch(() => null)) as { error?: string } | null
    throw new ApiError(body?.error ?? `request failed: ${res.status}`, res.status)
  }

  const json = async <T>(path: string, init?: RequestInit): Promise<T> =>
    (await request(path, init)).json() as Promise<T>

  const send = <T>(method: string, path: string, body: unknown): Promise<T> =>
    json<T>(path, {
      method,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    })

  // A commit with base answers 409 when base is not the latest. Without base (a create), 409 means
  // the id or the Source name is taken, which is not a stale base
  async function commit<T>(method: string, path: string, body: { base?: number }): Promise<T> {
    try {
      return await send<T>(method, path, body)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409 && body.base !== undefined) {
        throw new StaleBaseError(e.message, e.status)
      }
      throw e
    }
  }

  const fileUrl = (id: string, version: number, path: string) =>
    `/sites/${id}/versions/${version}/files/${encodePath(path)}`

  const client = {
    // ---- Sites

    listSites(query: SiteQuery = {}): Promise<SiteListResponse> {
      const p = new URLSearchParams()
      if (query.q) p.set('q', query.q)
      if (query.folder) p.set('folder', query.folder)
      if (query.published !== undefined) p.set('published', String(query.published))
      if (query.limit !== undefined) p.set('limit', String(query.limit))
      if (query.offset !== undefined) p.set('offset', String(query.offset))
      return json(`/sites?${p}`)
    },

    // Every Site that matches, fetched page by page: the first page tells the total, and the rest
    // are fetched in parallel
    async listAllSites(query: Omit<SiteQuery, 'limit' | 'offset'> = {}): Promise<SiteListResponse> {
      const page = (offset: number) => client.listSites({ ...query, limit: PAGE_SIZE, offset })
      const first = await page(0)
      const offsets = []
      for (let o = PAGE_SIZE; o < first.total; o += PAGE_SIZE) offsets.push(o)
      const rest = await Promise.all(offsets.map(page))
      return {
        sites: [first, ...rest].flatMap((r) => r.sites),
        total: first.total,
        indexing: first.indexing,
      }
    },

    // The Sites with exactly this Source name, across Folders (at most one, since Source names are
    // unique)
    async findSitesBySourceName(sourceName: string): Promise<SiteMeta[]> {
      return client.findSitesBySourceNames([sourceName])
    },

    // The Sites with any of these Source names, in one request (at most 100 names)
    async findSitesBySourceNames(sourceNames: string[]): Promise<SiteMeta[]> {
      const p = new URLSearchParams(sourceNames.map((n): [string, string] => ['sourceName', n]))
      p.set('limit', '100')
      const body = await json<SiteListResponse>(`/sites?${p}`)
      return body.sites
    },

    getSite: (id: string): Promise<SiteMeta> => json(`/sites/${id}`),

    // Create a Site from one HTML file. The Source name is the file name without its extension
    // unless given
    createSite(
      file: File,
      opts: { folderId?: string; sourceName?: string } = {},
    ): Promise<SiteMeta> {
      const form = new FormData()
      form.append('file', file)
      if (opts.folderId) form.append('folderId', opts.folderId)
      if (opts.sourceName) form.append('sourceName', opts.sourceName)
      return json('/sites', { method: 'POST', body: form })
    },

    moveSites: (ids: string[], folderId: string | null): Promise<SitesMoveResponse> =>
      send('POST', '/sites/move', { ids, folderId } satisfies SitesMove),

    updateSite: (id: string, patch: SitePatch): Promise<SiteMeta> =>
      send('PATCH', `/sites/${id}`, patch),

    async deleteSite(id: string): Promise<void> {
      await request(`/sites/${id}`, { method: 'DELETE' })
    },

    // Replace the Entry with one HTML file, keeping the other files, on top of base (the Version the change was made on). StaleBaseError if
    // base is not the latest
    async replaceEntry(id: string, file: File, base: number): Promise<SiteMeta> {
      const form = new FormData()
      form.append('file', file)
      form.append('base', String(base))
      try {
        return await json(`/sites/${id}/file`, { method: 'PUT', body: form })
      } catch (e) {
        if (e instanceof ApiError && e.status === 409) throw new StaleBaseError(e.message, e.status)
        throw e
      }
    },

    // The Entry's original (attachment)
    async downloadEntry(id: string): Promise<Blob> {
      return (await request(`/sites/${id}/download`)).blob()
    },

    // ---- Content

    // The hashes of Objects the Site does not have yet
    async missingObjects(id: string, sha256: string[]): Promise<string[]> {
      const body = await send<MissingObjectsResponse>('POST', `/sites/${id}/objects/missing`, {
        sha256,
      })
      return body.missing
    },

    // Put an Object at its content address. The server verifies the hash
    async putObject(id: string, sha256: string, body: Blob): Promise<void> {
      await request(`/sites/${id}/objects/${sha256}`, { method: 'PUT', body })
    },

    // Commit a tree as one Version. With create, this makes a new Site with this id
    commitTree: (id: string, body: TreePut): Promise<SiteMeta> =>
      commit('PUT', `/sites/${id}/tree`, body),

    // Apply changes to the base Version's tree. StaleBaseError if base is not the latest
    patchTree: (id: string, body: TreePatch): Promise<SiteMeta> =>
      commit('PATCH', `/sites/${id}/tree`, body),

    // The current Version's tree. version is the base for the next change
    getFiles: (id: string): Promise<SiteFilesResponse> => json(`/sites/${id}/files`),

    // ---- Versions

    listVersions: (id: string): Promise<VersionListResponse> => json(`/sites/${id}/versions`),

    getVersionFiles: (id: string, version: number): Promise<VersionFilesResponse> =>
      json(`/sites/${id}/versions/${version}/files`),

    async readFileText(id: string, version: number, path: string): Promise<string> {
      return (await request(fileUrl(id, version, path))).text()
    },

    // All the files of a version as a gzipped tar
    async readVersionArchive(id: string, version: number): Promise<ReadableStream<Uint8Array>> {
      const res = await request(`/sites/${id}/versions/${version}/archive`)
      if (!res.body) throw new ApiError('the archive has no body', res.status)
      return res.body
    },

    async readFileBytes(id: string, version: number, path: string): Promise<Uint8Array> {
      return new Uint8Array(await (await request(fileUrl(id, version, path))).arrayBuffer())
    },

    // Add a past Version's content as a new Version. Without version, the one before the latest
    restore(id: string, version?: number): Promise<SiteMeta> {
      const body: RestoreRequest = version === undefined ? {} : { version }
      return send('POST', `/sites/${id}/restore`, body)
    },

    // ---- Links

    getPreviewUrl: (id: string): Promise<PreviewUrlResponse> => json(`/sites/${id}/preview-url`),

    async getHistoryBase(id: string): Promise<string> {
      return (await json<HistoryBaseResponse>(`/sites/${id}/history-base`)).base
    },

    getShareLink: (id: string): Promise<ShareLinkResponse> => json(`/sites/${id}/share-link`),

    // ---- Folders

    listFolders: (): Promise<FolderListResponse> => json('/folders'),

    createFolder: (name: string): Promise<FolderMeta> => send('POST', '/folders', { name }),

    updateFolder: (id: string, patch: { name?: string; position?: number }): Promise<FolderMeta> =>
      send('PATCH', `/folders/${id}`, patch),

    async setFolderOrder(ids: string[]): Promise<void> {
      await request('/folders/order', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids } satisfies FolderOrder),
      })
    },

    async deleteFolder(id: string): Promise<void> {
      await request(`/folders/${id}`, { method: 'DELETE' })
    },
  }
  return client
}

export type { TreeFile }
