// Folder actions: create, rename and delete Folders, and move Sites into one

import { useCallback } from 'react'
import type { FolderMeta, SiteMeta } from '../../shared/api'
import { createFolder, deleteFolder, updateFolder, updateSite } from './api'
import { ellipsize } from './lib/text'
import type { FolderSelection, ToastState } from './types'

interface Options {
  folder: FolderSelection
  setFolder: (folder: FolderSelection) => void
  folderNames: Map<string, string>
  reload: () => Promise<void>
  setToast: (toast: ToastState) => void
  setError: (message: string | null) => void
  setSelection: (update: (prev: Set<string>) => Set<string>) => void
  setMoveSites: (sites: SiteMeta[] | null) => void
}

export function useFolderActions({
  folder,
  setFolder,
  folderNames,
  reload,
  setToast,
  setError,
  setSelection,
  setMoveSites,
}: Options) {
  // Moving sites to a Folder (shared by DnD, the move dialog and the selection bar). Runs silently +
  // undo toast. Sites already in the Folder are left out. The Selection is cleared when what moved
  // came from it (dragging a card outside the Selection keeps the Selection)
  const moveSitesToFolder = useCallback(
    async (targets: SiteMeta[], folderId: string | null) => {
      setMoveSites(null)
      setError(null)
      const moving = targets.filter((s) => s.folderId !== folderId)
      if (moving.length === 0) return
      const name = folderId === null ? 'unfiled' : (folderNames.get(folderId) ?? 'folder')
      setSelection((prev) => (moving.some((s) => prev.has(s.id)) ? new Set() : prev))
      // One PATCH per Site, in parallel. A failure of some leaves the rest moved
      const results = await Promise.allSettled(moving.map((s) => updateSite(s.id, { folderId })))
      const moved = moving.filter((_, i) => results[i]?.status === 'fulfilled')
      await reload()
      if (moved.length < moving.length) {
        setError(`${moving.length - moved.length} of ${moving.length} sites could not be moved`)
      }
      if (moved.length === 0) return
      const first = moved[0] as SiteMeta
      const what = moved.length === 1 ? `"${ellipsize(first.title)}"` : `${moved.length} sites`
      const already = targets.length - moving.length
      setToast({
        message: `Moved ${what} to ${name}${already > 0 ? ` (${already} already there)` : ''}`,
        undo: async () => {
          await Promise.allSettled(moved.map((s) => updateSite(s.id, { folderId: s.folderId })))
          await reload()
          setToast({ message: 'Undone' })
        },
      })
    },
    [reload, folderNames, setToast, setError, setSelection, setMoveSites],
  )

  const handleCreateFolder = useCallback(async () => {
    const name = prompt('New folder name')?.trim()
    if (!name) return
    setError(null)
    try {
      const created = await createFolder(name)
      await reload()
      setToast({ message: `Created folder "${created.name}"` })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'create failed')
    }
  }, [reload, setToast, setError])

  const handleRenameFolder = useCallback(
    async (target: FolderMeta) => {
      const name = prompt('Folder name', target.name)?.trim()
      if (!name || name === target.name) return
      setError(null)
      try {
        await updateFolder(target.id, { name })
        await reload()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'rename failed')
      }
    },
    [reload, setError],
  )

  const handleDeleteFolder = useCallback(
    async (target: FolderMeta) => {
      const suffix =
        target.siteCount > 0 ? ` Its ${target.siteCount} sites go back to unfiled.` : ''
      if (!confirm(`Delete folder "${target.name}"?${suffix}`)) return
      setError(null)
      try {
        await deleteFolder(target.id)
        // If the selected Folder was deleted, go to all (setFolder triggers refresh)
        if (folder === target.id) setFolder(null)
        else await reload()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'delete failed')
      }
    },
    [folder, reload, setFolder, setError],
  )

  return { moveSitesToFolder, handleCreateFolder, handleRenameFolder, handleDeleteFolder }
}
