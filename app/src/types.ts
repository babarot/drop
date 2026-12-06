import type { SiteMeta } from '../../shared/api'
import type { SiteDraft } from './lib/ingest'

// The admin app's own types. The API's types are in shared/api.ts

// An upload queue entry (UI only). A successful entry is removed from the queue right away
// and shown through the list and a toast, so there is no done state
export interface UploadItem {
  key: string
  filename: string
  state: 'uploading' | 'error'
  message?: string
  // false for validation errors (non-HTML / too large), which a retry cannot fix
  retryable: boolean
  // Kept for retrying a retryable error
  file?: File
  // Draft sent as one site (the Ingest result. Kept so a retry sends the same thing again)
  draft?: SiteDraft
  // replace is a replace of an existing site, asset adds an asset belonging to a site.
  // The success toast's text and action differ from upload
  kind: 'upload' | 'replace' | 'asset'
  // The replace target for kind === 'replace' / the owning site for kind === 'asset'.
  // Used for retries and the toast (undo)
  target?: SiteMeta
}

// The toast at the bottom of the admin app
export interface ToastState {
  message: string
  undoSiteId?: string
  // Target of the "publish and copy URL" action after a single successful upload
  publishSite?: SiteMeta
  // Generic undo, e.g. for Folder moves (separate from the restore-based undoSiteId)
  undo?: () => Promise<void>
}

// Folder bar selection (null = all)
export type FolderSelection = string | 'unfiled' | null
