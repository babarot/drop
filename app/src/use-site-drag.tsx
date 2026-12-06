// Dragging Sites onto Folders and reordering Folders (dnd-kit), and the preview that follows the
// cursor

import {
  type CollisionDetection,
  closestCenter,
  type DragEndEvent,
  type DragStartEvent,
  MouseSensor,
  pointerWithin,
  TouchSensor,
  useSensor,
  useSensors,
} from '@dnd-kit/core'
import { arrayMove } from '@dnd-kit/sortable'
import { Folder } from 'lucide-react'
import { useCallback, useRef, useState } from 'react'
import type { FolderMeta, SiteMeta } from '../../shared/api'
import { updateFolder } from './api'
import { ellipsize } from './lib/text'

// What is being dragged. Used for the DragOverlay preview and for deciding the pills' drop
// highlight. showDock is the result of checking the folder bar's visibility at drag start
// (autoScroll is off, so visibility does not change during the drag and the one-time check at start
// holds to the end). sites is the whole Selection when the drag started on a selected card, and
// only the dragged card otherwise
export type DragState =
  | { type: 'site'; sites: SiteMeta[]; showDock: boolean }
  | { type: 'folder'; folder: FolderMeta }
  | null

// Top area covered by the sticky brand bar (top 24px + height ~44px).
// If the folder bar's top edge is above this, it counts as hidden and the dock is shown
const BRAND_OVERLAY_HEIGHT = 72

// Site drags use pointerWithin only: a drop counts only when released right over a pill, and
// releasing anywhere else does nothing (= cancel). Mixing in closestCenter would always make the
// nearest Folder a candidate, so releasing elsewhere could no longer cancel. Only Folder reordering
// (sortable) needs detection in the gaps between items, so it keeps the fallback
export const collisionDetection: CollisionDetection = (args) => {
  const pointerCollisions = pointerWithin(args)
  if (String(args.active.id).startsWith('site-')) return pointerCollisions
  if (pointerCollisions.length > 0) return pointerCollisions
  return closestCenter(args)
}

interface Options {
  sites: SiteMeta[]
  folders: FolderMeta[]
  setFolders: (folders: FolderMeta[]) => void
  selection: Set<string>
  selectedSites: SiteMeta[]
  moveSitesToFolder: (targets: SiteMeta[], folderId: string | null) => Promise<void>
}

export function useSiteDrag({
  sites,
  folders,
  setFolders,
  selection,
  selectedSites,
  moveSitesToFolder,
}: Options) {
  const [dragging, setDragging] = useState<DragState>(null)

  // DnD. Mouse starts after moving 8px (to tell from a click), touch after a 200ms long press (to
  // tell from scrolling)
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 8 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 200, tolerance: 5 } }),
  )

  // Whether the whole folder bar is visible (not hidden by the brand bar).
  // If it is, no dock is shown (the same targets appearing twice would be confusing)
  const folderBarRef = useRef<HTMLElement>(null)
  const isFolderBarVisible = useCallback(() => {
    const el = folderBarRef.current
    if (!el) return false
    const rect = el.getBoundingClientRect()
    return rect.top >= BRAND_OVERLAY_HEIGHT && rect.bottom <= window.innerHeight
  }, [])

  // What a drag of this card carries: the whole Selection (in the list's order) when the card is
  // in it, and only the card otherwise. The Selection cannot change during a drag, so the start
  // and the end agree
  const carriedBy = useCallback(
    (site: SiteMeta) => (selection.has(site.id) ? selectedSites : [site]),
    [selection, selectedSites],
  )

  const handleDragStart = useCallback(
    (e: DragStartEvent) => {
      const id = String(e.active.id)
      if (id.startsWith('site-')) {
        const site = sites.find((p) => p.id === id.slice(5))
        if (!site) return
        setDragging({ type: 'site', sites: carriedBy(site), showDock: !isFolderBarVisible() })
      } else if (id.startsWith('folder-')) {
        const f = folders.find((x) => x.id === id.slice(7))
        if (f) setDragging({ type: 'folder', folder: f })
      }
    },
    [sites, folders, carriedBy, isFolderBarVisible],
  )

  // Use the active.id prefix to tell a site move from a Folder reorder
  const handleDragEnd = useCallback(
    (e: DragEndEvent) => {
      setDragging(null)
      const activeId = String(e.active.id)
      // DropDock pills are registered with a dock- prefix to avoid registering the same ids as the
      // folder bar, so strip it here to normalize them to the same handling
      const rawOverId = e.over ? String(e.over.id) : null
      const overId = rawOverId?.startsWith('dock-') ? rawOverId.slice(5) : rawOverId
      if (!overId) return

      if (activeId.startsWith('site-')) {
        const site = sites.find((p) => p.id === activeId.slice(5))
        if (!site) return
        const target =
          overId === 'unfiled' ? null : overId.startsWith('folder-') ? overId.slice(7) : undefined
        if (target === undefined) return
        void moveSitesToFolder(carriedBy(site), target)
        return
      }

      if (activeId.startsWith('folder-') && overId.startsWith('folder-') && activeId !== overId) {
        const from = folders.findIndex((f) => `folder-${f.id}` === activeId)
        const to = folders.findIndex((f) => `folder-${f.id}` === overId)
        if (from < 0 || to < 0) return
        // Update locally and optimistically, and persist only the rows whose position changed,
        // fire-and-forget (a failure is corrected by the next refresh)
        const next = arrayMove(folders, from, to).map((f, i) => ({ ...f, position: i }))
        const prevPos = new Map(folders.map((f) => [f.id, f.position]))
        setFolders(next)
        for (const f of next) {
          if (prevPos.get(f.id) !== f.position) {
            updateFolder(f.id, { position: f.position }).catch(() => {})
          }
        }
      }
    },
    [sites, folders, carriedBy, moveSitesToFolder, setFolders],
  )

  return { dragging, setDragging, sensors, folderBarRef, handleDragStart, handleDragEnd }
}

// Preview while dragging. The real element is dimmed, and this one follows the cursor. Several
// sites show as a stack with their count
export function DragPreview({ dragging }: { dragging: DragState }) {
  return dragging?.type === 'site' ? (
    dragging.sites.length > 1 ? (
      <div className="drag-stack">
        <span className="drag-stack-ghost" />
        <div className="drag-preview">
          {ellipsize(dragging.sites[0]?.title ?? '', 24)} +{dragging.sites.length - 1}
        </div>
        <span className="drag-count">{dragging.sites.length}</span>
      </div>
    ) : (
      <div className="drag-preview">{dragging.sites[0]?.title}</div>
    )
  ) : dragging?.type === 'folder' ? (
    <div className="folder-pill selected drag-preview-pill">
      <Folder size={14} />
      <span className="folder-pill-name">{dragging.folder.name}</span>
      <span className="n">{dragging.folder.siteCount}</span>
    </div>
  ) : null
}
