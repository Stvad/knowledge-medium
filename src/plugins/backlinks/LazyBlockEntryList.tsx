import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { Block } from '@/data/block'
import { measuredHeights, onScreenWhenLeft } from '@/components/util/lazyMountMemory.js'
import { registerPendingLazyMounts } from '@/components/util/lazyMountRegistry.js'
import { BLOCK_SHELL_ATTRIBUTE } from '@/extensions/blockInteraction.js'
import { nearestScrollableAncestor } from '@/utils/dom.js'
import { LazyBlockEntry } from './BlockEntry.tsx'
import { ENTRY_ESTIMATED_HEIGHT_PX, ENTRY_OVERSCAN_PX, entryCacheKey } from './entryPlacement.ts'

/** The first entries of a list, never slots. */
const EAGER_ENTRIES = 100
/** Twice an entry's own, so that its own observer finds it in time. */
const SLOT_OVERSCAN_PX = 2 * ENTRY_OVERSCAN_PX

interface LazyBlockEntryListProps {
  blocks: readonly Block[]
  className: string
  scopeIdOf: (block: Block) => string
  initialParentsOf?: (block: Block) => readonly Block[] | undefined
}

/**
 * A list of `LazyBlockEntry`s. One that waits off screen is only a placeholder,
 * but with state, effects and an observer of its own, and a page can have tens
 * of thousands of backlinks. So an entry past the first hundred starts as a
 * bare slot: a single element, watched by the list's one observer, that becomes
 * a `LazyBlockEntry` when it nears the screen or its block is wanted, and stays
 * one.
 *
 * Slots and entries are siblings under their block's key, never wrapped in
 * chunks. A chunk would remount the entries that cross its edge when the list
 * changes, and a slot must be findable by its block id: range selection, drag
 * and drop and keyboard moves read the rows still to come from the DOM.
 */
export const LazyBlockEntryList = ({blocks, className, scopeIdOf, initialParentsOf}: LazyBlockEntryListProps) => {
  const [entered, setEntered] = useState<ReadonlySet<string>>(() => new Set(blocks
    // What the reader left on screen shows in the first frame.
    .filter(block => onScreenWhenLeft.has(entryCacheKey(scopeIdOf(block), block.id)))
    .map(block => block.id)))
  const enter = useCallback((ids: readonly string[]) => setEntered(current => new Set([...current, ...ids])), [])
  // Remembered, so that an entry pushed out of the first hundred stays one.
  const arrived = blocks.slice(0, EAGER_ENTRIES).map(block => block.id).filter(id => !entered.has(id))
  if (arrived.length > 0) enter(arrived)

  const waiting = useMemo(
    // As `LazyViewportMount` does, nothing waits where nothing can observe.
    () => new Set(typeof IntersectionObserver === 'undefined'
      ? [] : blocks.map(block => block.id).filter(id => !entered.has(id))),
    [blocks, entered],
  )

  const listRef = useRef<HTMLDivElement | null>(null)
  useEffect(() => {
    const list = listRef.current
    if (!list || waiting.size === 0) return
    const observer = new IntersectionObserver(entries => {
      const near = entries.filter(entry => entry.isIntersecting)
        .map(entry => (entry.target as HTMLElement).dataset.lazyBlockId!)
      if (near.length > 0) enter(near)
    }, {root: nearestScrollableAncestor(list), rootMargin: `${SLOT_OVERSCAN_PX}px 0px`})
    for (const element of list.children) {
      if (waiting.has((element as HTMLElement).dataset.lazyBlockId ?? '')) observer.observe(element)
    }
    return () => observer.disconnect()
  }, [waiting, enter])

  useEffect(() => {
    if (waiting.size === 0) return
    return registerPendingLazyMounts({holds: id => waiting.has(id), mount: id => enter([id])})
  }, [waiting, enter])

  return (
    <div ref={listRef} className={className}>
      {blocks.map(block => {
        const scopeId = scopeIdOf(block)
        return waiting.has(block.id)
          ? (
            <div
              key={block.id}
              data-lazy-block-id={block.id}
              // A pointer landing here belongs to the row waiting here.
              {...{[BLOCK_SHELL_ATTRIBUTE]: 'true'}}
              style={{height: measuredHeights.get(entryCacheKey(scopeId, block.id)) ?? ENTRY_ESTIMATED_HEIGHT_PX}}
            />
          )
          : <LazyBlockEntry key={block.id} block={block} scopeId={scopeId} initialParents={initialParentsOf?.(block)}/>
      })}
    </div>
  )
}
