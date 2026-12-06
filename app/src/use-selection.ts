// The Selection: the Sites picked on the list to act on together. It covers only the list shown

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { SiteMeta } from '../../shared/api'
import type { SelectHow } from './components/site-card'
import type { FolderSelection } from './types'

interface Options {
  sites: SiteMeta[]
  folder: FolderSelection
  query: string
  // While an overlay is open, the keyboard shortcuts are left to it
  overlayOpen: boolean
}

export function useSelection({ sites, folder, query, overlayOpen }: Options) {
  // The Selection (site ids). Only Sites in the list shown: it is cleared when the Folder or the
  // search changes and pruned to the list after each refresh
  const [selection, setSelection] = useState<Set<string>>(() => new Set())
  // The last card toggled, where a Shift+click range starts
  const selectionAnchor = useRef<string | null>(null)

  // Selecting. Toggle flips one card; range selects every card between the last toggled one and
  // this one in the list's order (adding to the Selection, as in Finder)
  const handleSelect = useCallback(
    (site: SiteMeta, how: SelectHow) => {
      // Read the anchor now: the updater runs later, after the anchor below has moved to this card
      const anchor = selectionAnchor.current
      setSelection((prev) => {
        const next = new Set(prev)
        const ids = sites.map((s) => s.id)
        const from = anchor ? ids.indexOf(anchor) : -1
        const to = ids.indexOf(site.id)
        if (how === 'range' && from >= 0 && to >= 0) {
          const [lo, hi] = from < to ? [from, to] : [to, from]
          for (const id of ids.slice(lo, hi + 1)) next.add(id)
        } else if (next.has(site.id)) {
          next.delete(site.id)
        } else {
          next.add(site.id)
        }
        return next
      })
      selectionAnchor.current = site.id
    },
    [sites],
  )

  const clearSelection = useCallback(() => {
    setSelection((prev) => (prev.size === 0 ? prev : new Set()))
  }, [])

  // The Selection covers only the list shown, so a new Folder or search starts it over
  // biome-ignore lint/correctness/useExhaustiveDependencies: folder and query are the triggers
  useEffect(() => {
    clearSelection()
  }, [folder, query, clearSelection])

  // Drop ids that left the list (deleted, or moved out of the Folder shown)
  useEffect(() => {
    setSelection((prev) => {
      if (prev.size === 0) return prev
      const ids = new Set(sites.map((s) => s.id))
      const next = new Set([...prev].filter((id) => ids.has(id)))
      return next.size === prev.size ? prev : next
    })
  }, [sites])

  const selectedSites = useMemo(() => sites.filter((s) => selection.has(s.id)), [sites, selection])

  // Esc clears the Selection and ⌘A / Ctrl+A selects every Site in the list, unless typing in a
  // field or an overlay is open (the overlays handle their own keys)
  useEffect(() => {
    if (overlayOpen) return
    const onKeyDown = (e: KeyboardEvent) => {
      const t = e.target as HTMLElement | null
      if (t?.closest('input, textarea, select, [contenteditable="true"]')) return
      if (e.key === 'Escape') clearSelection()
      if (e.key === 'a' && (e.metaKey || e.ctrlKey) && sites.length > 0) {
        e.preventDefault()
        setSelection(new Set(sites.map((s) => s.id)))
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [overlayOpen, sites, clearSelection])

  return { selection, setSelection, handleSelect, clearSelection, selectedSites }
}
