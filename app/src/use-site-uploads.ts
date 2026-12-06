// Taking in drops and replaces: Ingest, matching a re-drop against existing Sites, the dialogs
// that ask (conflict, Entry choice, file name mismatch), sending, and retrying from the queue

import { useCallback, useState } from 'react'
import type { SiteMeta } from '../../shared/api'
import { MAX_PAGE_SIZE } from '../../shared/files'
import { findSitesBySourceName, freeSourceName, replaceSiteFile, uploadSite } from './api'
import { type DropPayload, htmlDraft, ingest, type SiteDraft, withEntry } from './lib/ingest'
import { ellipsize } from './lib/text'
import { sendTree } from './lib/upload'
import type { FolderSelection, ToastState } from './types'
import { invalidItem, useUploadQueue } from './use-upload-queue'

// A draft for which matching a re-drop found a same-named site. The user chooses between update and
// new
interface Conflict {
  draft: SiteDraft
  matches: SiteMeta[]
}

// Key for matching re-drops. Same rule as the server's sourceName derivation (parseHtmlUpload)
const sourceNameOf = (file: File) => file.name.replace(/\.html?$/i, '') || 'untitled'

interface Options {
  // The Folder shown. A new upload while a Folder is shown goes straight into that Folder
  folder: FolderSelection
  // Refetch the lists after a change
  reload: () => Promise<void>
  setToast: (toast: ToastState) => void
  setError: (message: string | null) => void
}

export function useSiteUploads({ folder, reload, setToast, setError }: Options) {
  // The global upload queue (shown right below the Dropzone). The assets dialog has its own
  // instance
  const {
    items: uploads,
    uploading,
    progress,
    patch: patchUpload,
    remove: removeUpload,
    push: pushUploads,
    enqueue,
    extendBatch,
    run: runUpload,
  } = useUploadQueue()
  const [conflicts, setConflicts] = useState<Conflict[]>([])
  // Drafts whose Entry could not be decided (several HTML files and no index.html at the root). The
  // user picks one at a time
  const [entryChoices, setEntryChoices] = useState<SiteDraft[]>([])
  // Pending confirmation when the file chosen for replace does not match the site's name (replace
  // is one at a time, so no queue)
  const [replaceConfirm, setReplaceConfirm] = useState<{ site: SiteMeta; file: File } | null>(null)

  // Run one item; on success remove the entry and return the SiteMeta. On failure set the entry to
  // error and carry on. With target, this is a replace of an existing site rather than a new upload
  const runOne = useCallback(
    async (key: string, file: File, target?: SiteMeta): Promise<SiteMeta | null> => {
      // A new upload while a Folder is shown goes straight into that Folder
      const intoFolder = typeof folder === 'string' && folder !== 'unfiled' ? folder : undefined
      return runUpload(
        key,
        async () =>
          target
            ? replaceSiteFile(target.id, file, target.version)
            : uploadSite(file, intoFolder, await freeSourceName(sourceNameOf(file))),
        target ? 'update failed' : 'upload failed',
      )
    },
    [runUpload, folder],
  )

  // Run one replace. The caller has already enqueued the entry. A replace is confirmed one at a
  // time from a dialog or menu, so each gets its own toast rather than an aggregate
  const runReplace = useCallback(
    async (key: string, target: SiteMeta, file: File) => {
      extendBatch(1)
      const site = await runOne(key, file, target)
      if (site) {
        await reload()
        setToast({ message: `Updated "${ellipsize(site.title)}"`, undoSiteId: target.id })
      }
    },
    [extendBatch, runOne, reload, setToast],
  )

  // Send a multi-file draft as one tree, making one Version in one Commit.
  // With target, replace that site's tree with this drop's content (files not in the drop are
  // gone from the new Version and stay in older Versions. ADR-004)
  const runTree = useCallback(
    async (key: string, draft: SiteDraft, target?: SiteMeta): Promise<SiteMeta | null> => {
      const intoFolder = typeof folder === 'string' && folder !== 'unfiled' ? folder : undefined
      return runUpload(
        key,
        async () =>
          sendTree(
            target
              ? { siteId: target.id, base: target.version }
              : {
                  create: {
                    sourceName: await freeSourceName(draft.sourceName),
                    folderId: intoFolder,
                  },
                },
            draft.entry as string,
            draft.files,
            (message) => patchUpload(key, { message }),
          ),
        target ? 'update failed' : 'upload failed',
      )
    },
    [runUpload, folder, patchUpload],
  )

  // Run one draft. A single loose HTML takes the existing route (POST /sites for new, an Entry-only
  // replace for updates, keeping the other files). Everything else is sent as a tree
  const runDraft = useCallback(
    (key: string, draft: SiteDraft, target?: SiteMeta): Promise<SiteMeta | null> => {
      const only = draft.files.length === 1 ? draft.files[0] : undefined
      if (only && draft.naming === 'html') {
        return runOne(key, only.file, target)
      }
      return runTree(key, draft, target)
    },
    [runOne, runTree],
  )

  // One draft = one site. With target, an update of an existing site
  const runGroup = useCallback(
    async (draft: SiteDraft, target?: SiteMeta): Promise<SiteMeta | null> => {
      const entry = draft.files.find((f) => f.path === draft.entry) ?? draft.files[0]
      const key = enqueue(entry?.file as File, target ? 'replace' : 'upload', target, draft)
      extendBatch(1)
      return runDraft(key, draft, target)
    },
    [enqueue, extendBatch, runDraft],
  )

  // Batch completion toast. For a single item, offer "publish and copy URL" (new sites are created
  // private). The asset count is not shown (failures are visible as error entries in the queue)
  const finishBatch = useCallback(
    (succeeded: SiteMeta[]) => {
      const first = succeeded[0]
      if (succeeded.length === 1 && first) {
        setToast({
          message: `Uploaded "${ellipsize(first.title)}"`,
          publishSite: first,
        })
      } else if (succeeded.length >= 2) {
        setToast({ message: `Uploaded ${succeeded.length} sites` })
      }
    },
    [setToast],
  )

  // Match drafts before sending. They are matched against all sites regardless of the search and
  // Folder filters, so an exact sourceName route is used instead of the list. Directories are
  // looked up by several names (SiteDraft.matchNames)
  const processDrafts = useCallback(
    async (drafts: SiteDraft[]) => {
      if (drafts.length === 0) return
      const found: Conflict[] = []
      const fresh: SiteDraft[] = []
      try {
        for (const draft of drafts) {
          const lists = await Promise.all(draft.matchNames.map(findSitesBySourceName))
          const matches = [...new Map(lists.flat().map((m) => [m.id, m])).values()]
          if (matches.length === 0) fresh.push(draft)
          else found.push({ draft, matches })
        }
      } catch (e) {
        setError(e instanceof Error ? e.message : 'upload failed')
        return
      }
      if (found.length > 0) setConflicts((prev) => [...prev, ...found])
      if (fresh.length === 0) return

      // One failure does not stop the rest. Serial for simplicity, not for ordering or the like
      const succeeded: SiteMeta[] = []
      for (const draft of fresh) {
        const site = await runGroup(draft)
        if (site) succeeded.push(site)
      }
      await reload()
      finishBatch(succeeded)
    },
    [reload, runGroup, finishBatch, setError],
  )

  // Taking in a drop. Ingest turns files, directories and zips into drafts per Site
  // (app/src/lib/ingest.ts). What cannot be taken in is not silently discarded but shown as an
  // error entry (not retryable). Drafts whose Entry cannot be decided are sent after choosing in
  // the selection dialog
  const handleDropPayload = useCallback(
    async (payload: DropPayload) => {
      setError(null)
      let result: Awaited<ReturnType<typeof ingest>>
      try {
        result = await ingest(payload)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'failed to read the drop')
        return
      }
      pushUploads(result.errors.map((e) => invalidItem(e.name, e.message)))
      const pending = result.drafts.filter((d) => d.entry === null)
      if (pending.length > 0) setEntryChoices((prev) => [...prev, ...pending])
      await processDrafts(result.drafts.filter((d) => d.entry !== null))
    },
    [pushUploads, processDrafts, setError],
  )

  const entryChoice = entryChoices[0]

  const shiftEntryChoice = useCallback(() => {
    setEntryChoices((prev) => prev.slice(1))
  }, [])

  const handleEntryChoose = useCallback(
    async (page: string) => {
      const draft = entryChoices[0]
      if (!draft) return
      shiftEntryChoice()
      await processDrafts([withEntry(draft, page)])
    },
    [entryChoices, shiftEntryChoice, processDrafts],
  )

  const handleRetryUpload = useCallback(
    async (key: string) => {
      const item = uploads.find((u) => u.key === key)
      if (!item?.file || item.state !== 'error' || !item.retryable) return
      setError(null)
      patchUpload(key, { state: 'uploading', message: undefined })
      if (item.draft) {
        extendBatch(1)
        const site = await runDraft(key, item.draft, item.target)
        if (site) {
          await reload()
          if (item.target) {
            setToast({ message: `Updated "${ellipsize(site.title)}"`, undoSiteId: site.id })
          } else {
            finishBatch([site])
          }
        }
        return
      }
      if (item.kind === 'replace' && item.target) {
        await runReplace(key, item.target, item.file)
        return
      }
      extendBatch(1)
      const site = await runOne(key, item.file)
      if (site) {
        await reload()
        finishBatch([site])
      }
    },
    [
      uploads,
      patchUpload,
      runDraft,
      runReplace,
      extendBatch,
      runOne,
      reload,
      finishBatch,
      setToast,
      setError,
    ],
  )

  const shiftConflict = useCallback(() => {
    setConflicts((prev) => prev.slice(1))
  }, [])

  const handleConflictUpdate = useCallback(
    async (target: SiteMeta) => {
      const conflict = conflicts[0]
      if (!conflict) return
      shiftConflict()
      setError(null)
      // The dialog closes as soon as a choice is made; the queue row shows the progress
      const site = await runGroup(conflict.draft, target)
      if (site) {
        await reload()
        setToast({ message: `Updated "${ellipsize(site.title)}"`, undoSiteId: target.id })
      }
    },
    [conflicts, shiftConflict, runGroup, reload, setToast, setError],
  )

  const handleConflictCreateNew = useCallback(async () => {
    const conflict = conflicts[0]
    if (!conflict) return
    shiftConflict()
    setError(null)
    const site = await runGroup(conflict.draft)
    if (site) {
      await reload()
      finishBatch([site])
    }
  }, [conflicts, shiftConflict, runGroup, reload, finishBatch, setError])

  const handleReplace = useCallback(
    async (site: SiteMeta, file: File) => {
      setError(null)
      // Same as the drop route: an oversized file is shown as a non-retryable error entry
      if (file.size > MAX_PAGE_SIZE) {
        pushUploads([
          invalidItem(file.name, `Exceeds ${MAX_PAGE_SIZE / 1024 / 1024}MB`, 'replace', site),
        ])
        return
      }
      // A file name mismatch is likely a mistake, so ask for confirmation. A match (correct use)
      // stays frictionless
      if (sourceNameOf(file) !== site.sourceName) {
        setReplaceConfirm({ site, file })
        return
      }
      await runReplace(enqueue(file, 'replace', site), site, file)
    },
    [enqueue, pushUploads, runReplace, setError],
  )

  const handleMismatchUpdate = useCallback(async () => {
    if (!replaceConfirm) return
    const { site, file } = replaceConfirm
    setReplaceConfirm(null)
    await runReplace(enqueue(file, 'replace', site), site, file)
  }, [replaceConfirm, enqueue, runReplace])

  const handleMismatchCreateNew = useCallback(async () => {
    if (!replaceConfirm) return
    const { file } = replaceConfirm
    setReplaceConfirm(null)
    setError(null)
    let draft: SiteDraft
    try {
      draft = htmlDraft(file)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'upload failed')
      return
    }
    const site = await runGroup(draft)
    if (site) {
      await reload()
      finishBatch([site])
    }
  }, [replaceConfirm, runGroup, reload, finishBatch, setError])

  return {
    uploads,
    uploading,
    progress,
    removeUpload,
    handleDropPayload,
    handleRetryUpload,
    handleReplace,
    conflict: conflicts[0],
    shiftConflict,
    handleConflictUpdate,
    handleConflictCreateNew,
    entryChoice,
    shiftEntryChoice,
    handleEntryChoose,
    replaceConfirm,
    cancelReplaceConfirm: () => setReplaceConfirm(null),
    handleMismatchUpdate,
    handleMismatchCreateNew,
  }
}
