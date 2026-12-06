import { DndContext, DragOverlay } from '@dnd-kit/core'
import { Bubbles } from 'lucide-react'
import { useCallback, useEffect, useMemo, useState } from 'react'
import type { FolderMeta, SiteMeta } from '../../shared/api'
import { getSite, listFolders, listSites } from './api'
import { BrandMenu } from './components/brand-menu'
import { ConflictDialog } from './components/conflict-dialog'
import { DropDock } from './components/drop-dock'
import { Dropzone } from './components/dropzone'
import { EntryDialog } from './components/entry-dialog'
import { FilesDialog } from './components/files-dialog'
import { FolderBar } from './components/folder-bar'
import { MoveDialog } from './components/move-dialog'
import { PreviewSheet } from './components/preview-sheet'
import { ReplaceMismatchDialog } from './components/replace-mismatch-dialog'
import { SelectionBar } from './components/selection-bar'
import { SiteList } from './components/site-list'
import { ThemeToggle } from './components/theme-toggle'
import { Toast } from './components/toast'
import { TokensDialog } from './components/tokens-dialog'
import { UploadQueue } from './components/upload-queue'
import { VersionHistory } from './components/version-history'
import type { FolderSelection, ToastState } from './types'
import { useFolderActions } from './use-folder-actions'
import { useMarquee } from './use-marquee'
import { useSelection } from './use-selection'
import { useSiteActions } from './use-site-actions'
import { collisionDetection, DragPreview, useSiteDrag } from './use-site-drag'
import { useSiteUploads } from './use-site-uploads'

// The admin app's one screen. The state shown (the lists, the dialogs open, the toast) is here; what
// each part does is in the use-* hooks next to it
export function App() {
  const [sites, setSites] = useState<SiteMeta[]>([])
  const [total, setTotal] = useState(0)
  // Not true until the first fetch finishes. Without telling "not fetched yet" from "really zero",
  // 0 sites / No sites yet flashes right after a reload
  const [loaded, setLoaded] = useState(false)
  const [query, setQuery] = useState('')
  const [tokensOpen, setTokensOpen] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [toast, setToast] = useState<ToastState | null>(null)
  const [historySite, setHistorySite] = useState<SiteMeta | null>(null)
  // The sheet shows the Site as the list has it now, so its version (the base of a replace from the
  // sheet) follows every reload. The snapshot is the fallback while the list does not have it
  const [previewSnapshot, setPreviewSite] = useState<SiteMeta | null>(null)
  const previewSite = previewSnapshot
    ? (sites.find((s) => s.id === previewSnapshot.id) ?? previewSnapshot)
    : null
  const [filesSite, setFilesSite] = useState<SiteMeta | null>(null)
  // Folder bar selection (null = all). It is the list's filter itself
  const [folder, setFolder] = useState<FolderSelection>(null)
  const [folders, setFolders] = useState<FolderMeta[]>([])
  const [unfiledCount, setUnfiledCount] = useState(0)
  // Target sites of the move to folder… dialog (one from a card menu, or the whole Selection)
  const [moveSites, setMoveSites] = useState<SiteMeta[] | null>(null)
  const openMove = useCallback((site: SiteMeta) => setMoveSites([site]), [])

  // Refetch the site list and the Folder list (counts) together (moves and deletes change both).
  // folder is read through the closure, so when the selection changes refresh's identity changes
  // too and the useEffect refetches
  const refresh = useCallback(
    async (q: string, f: FolderSelection = folder) => {
      try {
        const [siteRes, folderRes] = await Promise.all([listSites(q, f), listFolders()])
        setSites(siteRes.sites)
        setTotal(siteRes.total)
        setFolders(folderRes.folders)
        setUnfiledCount(folderRes.unfiledCount)
      } catch (e) {
        setError(e instanceof Error ? e.message : 'failed to load sites')
      }
      // Set loaded on failure too (an error message is shown, so do not keep the skeleton spinning)
      setLoaded(true)
    },
    [folder],
  )

  useEffect(() => {
    refresh(query)
  }, [refresh, query])

  const reload = useCallback(() => refresh(query), [refresh, query])

  // Navigation from the shell (SSR bar): ?history={id} opens history, ?files={id} the files dialog
  // (also accepting ?assets= from shells left open and old links),
  // ?move={id} the move to folder dialog
  useEffect(() => {
    const params = new URLSearchParams(location.search)
    const historyId = params.get('history')
    const filesId = params.get('files') ?? params.get('assets')
    const moveId = params.get('move')
    if (!historyId && !filesId && !moveId) return
    history.replaceState(null, '', '/sites')
    const [id, open] = historyId
      ? ([historyId, setHistorySite] as const)
      : filesId
        ? ([filesId, setFilesSite] as const)
        : ([moveId as string, openMove] as const)
    getSite(id)
      .then(open)
      .catch((e) => setError(e instanceof Error ? e.message : 'failed to load site'))
  }, [openMove])

  const {
    uploads,
    uploading,
    progress,
    removeUpload,
    handleDropPayload,
    handleRetryUpload,
    handleReplace,
    conflict,
    shiftConflict,
    handleConflictUpdate,
    handleConflictCreateNew,
    entryChoice,
    shiftEntryChoice,
    handleEntryChoose,
    replaceConfirm,
    cancelReplaceConfirm,
    handleMismatchUpdate,
    handleMismatchCreateNew,
  } = useSiteUploads({ folder, reload, setToast, setError })

  // While an overlay is shown, take the background out of focus and interaction (making aria-modal
  // effective)
  const overlayOpen = Boolean(
    previewSite ||
      historySite ||
      filesSite ||
      conflict ||
      entryChoice ||
      replaceConfirm ||
      moveSites,
  )

  const { selection, setSelection, handleSelect, clearSelection, selectedSites } = useSelection({
    sites,
    folder,
    query,
    overlayOpen,
  })

  const folderNames = useMemo(() => new Map(folders.map((f) => [f.id, f.name])), [folders])
  // Count for the all pill. The list's total is after the search and Folder filters, so it comes
  // from the counts
  const allCount = useMemo(
    () => folders.reduce((sum, f) => sum + f.siteCount, unfiledCount),
    [folders, unfiledCount],
  )

  const { moveSitesToFolder, handleCreateFolder, handleRenameFolder, handleDeleteFolder } =
    useFolderActions({
      folder,
      setFolder,
      folderNames,
      reload,
      setToast,
      setError,
      setSelection,
      setMoveSites,
    })

  const {
    handlePublishCopy,
    handleShareLink,
    handleDownload,
    handleRestoreVersion,
    handleUndo,
    handleTogglePublished,
    handleDelete,
  } = useSiteActions({ toast, reload, setToast, setError, setHistorySite })

  const { dragging, setDragging, sensors, folderBarRef, handleDragStart, handleDragEnd } =
    useSiteDrag({ sites, folders, setFolders, selection, selectedSites, moveSitesToFolder })

  const marquee = useMarquee({
    enabled: !overlayOpen && dragging === null,
    selection,
    onSelect: useCallback(
      (ids: Set<string>) => {
        setSelection((prev) =>
          prev.size === ids.size && [...ids].every((id) => prev.has(id)) ? prev : ids,
        )
      },
      [setSelection],
    ),
  })
  const draggingIds = useMemo(
    () => (dragging?.type === 'site' ? new Set(dragging.sites.map((s) => s.id)) : undefined),
    [dragging],
  )
  // The toast's undo: the generic undo (Folder move) takes priority, otherwise the restore-based
  // one
  const toastUndoFn = toast?.undo
  const toastUndo = toastUndoFn
    ? () => {
        setToast(null)
        void toastUndoFn()
      }
    : toast?.undoSiteId
      ? handleUndo
      : undefined

  return (
    <div className="container">
      <DndContext
        sensors={sensors}
        collisionDetection={collisionDetection}
        onDragStart={handleDragStart}
        onDragEnd={handleDragEnd}
        onDragCancel={() => setDragging(null)}
        // The DropDock (fixed) always puts drop targets within reach during a drag,
        // so auto-scrolling during a drag is unnecessary. dnd-kit's scroll correction is known to
        // shift the rects of fixed elements, so scrolling is not allowed to happen at all
        autoScroll={false}
      >
        <div inert={overlayOpen}>
          <div className="brand glass">
            <h1 aria-label="drop" title="drop">
              <Bubbles size={20} />
            </h1>
            {loaded && <span className="count">{total} sites</span>}
            <ThemeToggle />
            <BrandMenu
              onCopied={() => setToast({ message: 'Copied the prompt' })}
              onTokens={() => setTokensOpen(true)}
            />
          </div>

          <Dropzone onDrop={handleDropPayload} uploading={uploading} />
          <UploadQueue
            items={uploads}
            progress={progress}
            onRetry={handleRetryUpload}
            onRemove={removeUpload}
          />
          {error && <p className="error">{error}</p>}

          <div className="search">
            <input
              type="search"
              placeholder="search title..."
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
          </div>

          <FolderBar
            navRef={folderBarRef}
            folders={folders}
            unfiledCount={unfiledCount}
            totalCount={allCount}
            selected={folder}
            onSelect={setFolder}
            onCreate={handleCreateFolder}
            onRename={handleRenameFolder}
            onDelete={handleDeleteFolder}
            draggingSite={dragging?.type === 'site'}
          />

          <SiteList
            sites={sites}
            loading={!loaded}
            folderNames={folder === null ? folderNames : undefined}
            selection={selection}
            draggingIds={draggingIds}
            onSelect={handleSelect}
            onPreview={setPreviewSite}
            onCopied={() => setToast({ message: 'Copied the URL' })}
            onShareLink={handleShareLink}
            onTogglePublished={handleTogglePublished}
            onDelete={handleDelete}
            onReplace={handleReplace}
            onDownload={handleDownload}
            onHistory={setHistorySite}
            onFiles={setFilesSite}
            onMove={openMove}
          />
        </div>

        {/* While a site is dragged, show the drop-target dock at the bottom only when the folder
            bar is off screen (if the bar is visible, drop onto it; showing both would confuse) */}
        {dragging?.type === 'site' && dragging.showDock && (
          <DropDock folders={folders} unfiledCount={unfiledCount} />
        )}

        <DragOverlay dropAnimation={null}>
          <DragPreview dragging={dragging} />
        </DragOverlay>
      </DndContext>

      {previewSite && (
        <PreviewSheet
          site={previewSite}
          onCopied={() => setToast({ message: 'Copied the URL' })}
          onShareLink={handleShareLink}
          onClose={() => setPreviewSite(null)}
          onTogglePublished={(p) => void handleTogglePublished(p)}
          onDelete={(p) => {
            void handleDelete(p).then((deleted) => {
              if (deleted) setPreviewSite(null)
            })
          }}
          onReplace={handleReplace}
          onDownload={handleDownload}
          onHistory={setHistorySite}
          onFiles={setFilesSite}
          onMove={openMove}
        />
      )}

      {historySite && (
        <VersionHistory
          site={historySite}
          onRestore={(v) => handleRestoreVersion(historySite, v)}
          onClose={() => setHistorySite(null)}
        />
      )}

      {filesSite && (
        <FilesDialog
          site={filesSite}
          onCopied={() => setToast({ message: 'Copied the path' })}
          onChanged={reload}
          onClose={() => setFilesSite(null)}
        />
      )}

      {!conflict && entryChoice && (
        <EntryDialog
          name={entryChoice.label}
          pages={entryChoice.pages}
          onChoose={handleEntryChoose}
          onCancel={shiftEntryChoice}
        />
      )}
      {conflict && (
        <ConflictDialog
          name={conflict.draft.sourceName}
          replacesTree={!(conflict.draft.naming === 'html' && conflict.draft.files.length === 1)}
          fileCount={conflict.draft.files.length}
          matches={conflict.matches}
          folderNames={folderNames}
          onUpdate={handleConflictUpdate}
          onCreateNew={handleConflictCreateNew}
          onCancel={shiftConflict}
        />
      )}

      {moveSites && (
        <MoveDialog
          sites={moveSites}
          folders={folders}
          unfiledCount={unfiledCount}
          onMove={(folderId) => void moveSitesToFolder(moveSites, folderId)}
          onCancel={() => setMoveSites(null)}
        />
      )}

      {tokensOpen && <TokensDialog onClose={() => setTokensOpen(false)} />}

      {marquee && (
        <div
          className="marquee"
          style={{
            left: marquee.left,
            top: marquee.top,
            width: marquee.width,
            height: marquee.height,
          }}
        />
      )}

      {replaceConfirm && (
        <ReplaceMismatchDialog
          file={replaceConfirm.file}
          site={replaceConfirm.site}
          onUpdate={handleMismatchUpdate}
          onCreateNew={handleMismatchCreateNew}
          onCancel={cancelReplaceConfirm}
        />
      )}

      {/* Shares the toast's spot, so it steps aside while a toast is shown (a move clears the
          Selection and shows its toast) and during a drag (the dock is there) */}
      {selection.size > 0 && !toast && !dragging && !overlayOpen && (
        <SelectionBar
          count={selection.size}
          onMove={() => setMoveSites(selectedSites)}
          onClear={clearSelection}
        />
      )}

      {toast && (
        <Toast
          message={toast.message}
          action={
            toast.publishSite
              ? { label: 'publish & copy url', onClick: handlePublishCopy }
              : undefined
          }
          onUndo={toastUndo}
          onDismiss={() => setToast(null)}
        />
      )}
    </div>
  )
}
