// Sending a file tree from the admin app, through the shared sender (shared/upload.ts)

import type { SiteMeta } from '../../../shared/api'
import { type Progress, sendPatch as patch, sendTree as tree } from '../../../shared/upload'
import { client } from '../api'

// A dropped file with its Path in the Site. The admin app keeps the File (its name is shown)
export interface IncomingFile {
  path: string
  file: File
}

export const sendTree = (
  target: { siteId: string; base: number } | { create: { sourceName: string; folderId?: string } },
  entry: string,
  files: IncomingFile[],
  onProgress?: Progress,
): Promise<SiteMeta> => tree(client, target, entry, files, onProgress)

export const sendPatch = (
  siteId: string,
  base: number,
  change: { put?: IncomingFile[]; delete?: string[]; entry?: string },
  onProgress?: Progress,
): Promise<SiteMeta> => patch(client, siteId, base, change, onProgress)
