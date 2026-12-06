// Actions on one Site from the list, the preview sheet and the history dialog: publish, share
// link, download, restore and its undo, delete

import { useCallback } from 'react'
import type { SiteMeta, VersionMeta } from '../../shared/api'
import { deleteSite, fetchShareLink, restoreSite, updateSite } from './api'
import { copyWhenReady } from './lib/clipboard'
import { siteDownload } from './lib/download'
import { ellipsize } from './lib/text'
import type { ToastState } from './types'

interface Options {
  toast: ToastState | null
  reload: () => Promise<void>
  setToast: (toast: ToastState | null) => void
  setError: (message: string | null) => void
  setHistorySite: (site: SiteMeta | null) => void
}

export function useSiteActions({ toast, reload, setToast, setError, setHistorySite }: Options) {
  // The toast's "publish and copy URL". An await in between expires transient activation and
  // Safari and others throw NotAllowedError, so copy synchronously first, then publish
  const handlePublishCopy = useCallback(() => {
    const site = toast?.publishSite
    if (!site) return
    void navigator.clipboard.writeText(`${location.origin}/p/${site.id}`)
    setToast(null)
    updateSite(site.id, { published: true })
      .then(async () => {
        await reload()
        setToast({ message: 'Published and copied the URL' })
      })
      .catch(() => setError('Copied the URL, but publishing failed'))
  }, [toast, reload, setToast, setError])

  // Issue and copy a short-lived share link. The fetch starts right under the click without
  // awaiting, and the clipboard write is reserved before the value arrives (copyWhenReady). Calling
  // writeText after an await expires transient activation and Safari and others throw
  // NotAllowedError (the same constraint as handlePublishCopy)
  const handleShareLink = useCallback(
    async (site: SiteMeta) => {
      const req = fetchShareLink(site.id)
      const copied = await copyWhenReady(req.then((link) => link.url))
      const link = await req.catch(() => null)
      if (!link) {
        setError('Failed to create the share link')
        return
      }
      const until = new Date(Date.now() + link.expiresIn * 1000)
      const hhmm = `${String(until.getHours()).padStart(2, '0')}:${String(until.getMinutes()).padStart(2, '0')}`
      const minutes = Math.round(link.expiresIn / 60)
      // If the reservation did not work, ask the user to press again. Holding the issued link and
      // waiting for a second click would also work, but pressing again gets the full 10 minutes, so
      // it is not kept
      setToast({
        message: copied
          ? `Copied a link valid for ${minutes} min (until ${hhmm})`
          : 'Could not copy. Please try again',
      })
    },
    [
      setError, // If the reservation did not work, ask the user to press again. Holding the issued link and
      // waiting for a second click would also work, but pressing again gets the full 10 minutes, so
      // it is not kept
      setToast,
    ],
  )

  const handleDownload = useCallback(
    async (site: SiteMeta) => {
      setError(null)
      try {
        // A multi-file Site's zip is built in the browser. It takes time, so progress is shown in a
        // toast
        const { blob, filename } = await siteDownload(site, (message) => setToast({ message }))
        const url = URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = filename
        document.body.appendChild(a)
        a.click()
        a.remove()
        URL.revokeObjectURL(url)
        // For a zip, replace the progress toast with a completion message (a single HTML shows no
        // toast)
        if (filename.endsWith('.zip')) setToast({ message: `Downloaded ${filename}` })
      } catch (e) {
        setError(e instanceof Error ? e.message : 'download failed')
      }
    },
    [setError, setToast],
  )

  // restore from the history dialog. It works by revert (adding the selected Version's content as a
  // new Version), so the toast's undo (handleUndo = restore without a version) undoes it as is
  const handleRestoreVersion = useCallback(
    async (site: SiteMeta, version: VersionMeta) => {
      setHistorySite(null)
      setError(null)
      try {
        const restored = await restoreSite(site.id, version.version)
        await reload()
        const d = new Date(version.createdAt)
        const stamp = `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
        setToast({
          message: `Restored "${ellipsize(restored.title)}" to the version from ${stamp}`,
          undoSiteId: site.id,
        })
      } catch (e) {
        setError(e instanceof Error ? e.message : 'restore failed')
      }
    },
    [reload, setToast, setHistorySite, setError],
  )

  const handleUndo = useCallback(async () => {
    if (!toast?.undoSiteId) return
    const id = toast.undoSiteId
    setToast(null)
    setError(null)
    try {
      await restoreSite(id)
      await reload()
      setToast({ message: 'Undone' })
    } catch (e) {
      setError(e instanceof Error ? e.message : 'restore failed')
    }
  }, [toast, reload, setToast, setError])

  const handleTogglePublished = useCallback(
    async (site: SiteMeta) => {
      setError(null)
      try {
        await updateSite(site.id, { published: !site.published })
        await reload()
      } catch (e) {
        setError(e instanceof Error ? e.message : 'update failed')
      }
    },
    [reload, setError],
  )

  const handleDelete = useCallback(
    async (site: SiteMeta): Promise<boolean> => {
      if (!confirm(`Delete "${site.title}"?`)) return false
      setError(null)
      try {
        await deleteSite(site.id)
        await reload()
        return true
      } catch (e) {
        setError(e instanceof Error ? e.message : 'delete failed')
        return false
      }
    },
    [reload, setError],
  )

  return {
    handlePublishCopy,
    handleShareLink,
    handleDownload,
    handleRestoreVersion,
    handleUndo,
    handleTogglePublished,
    handleDelete,
  }
}
