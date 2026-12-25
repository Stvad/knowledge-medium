import { useMemo, type ReactNode } from 'react'
import type { Block } from '@/data/block'
import { LazyViewportMount } from '@/components/util/LazyViewportMount.js'
import { ENTRY_ESTIMATED_HEIGHT_PX, ENTRY_OVERSCAN_PX } from './BlockEntry.tsx'

const CHUNK_SIZE = 100

/** `items` in order: a head of up to twice `size`, then chunks of exactly
 *  `size`. Counted from the END, because a new backlink lands at the head: it
 *  then leaves every later chunk, and what is open for editing there, alone. */
export const chunksFromEnd = <T,>(items: readonly T[], size: number): {head: readonly T[]; tail: readonly T[][]} => {
  const tailChunks = Math.max(0, Math.floor(items.length / size) - 1)
  const headLength = items.length - tailChunks * size
  return {
    head: items.slice(0, headLength),
    tail: Array.from({length: tailChunks}, (_, index) =>
      items.slice(headLength + index * size, headLength + (index + 1) * size)),
  }
}

interface LazyBlockEntryListProps {
  blocks: readonly Block[]
  /** Names the list among those that can show the same blocks. */
  listKey: string
  /** The layout of the entries, applied inside each chunk as well. */
  className: string
  /** A `LazyBlockEntry` keyed by its block. */
  renderEntry: (block: Block) => ReactNode
}

/**
 * A list of `LazyBlockEntry`s. An entry far from the screen is only a
 * placeholder, but one with its own state, effects and observer, and a page can
 * have tens of thousands of backlinks. So past the head, one placeholder stands
 * for a whole chunk until it nears the screen or one of its blocks is wanted.
 */
export const LazyBlockEntryList = ({blocks, listKey, className, renderEntry}: LazyBlockEntryListProps) => {
  const {head, tail} = useMemo(() => {
    const chunks = chunksFromEnd(blocks, CHUNK_SIZE)
    return {head: chunks.head, tail: chunks.tail.map(chunk => ({chunk, ids: chunk.map(block => block.id)}))}
  }, [blocks])

  return (
    <div className={className}>
      {head.map(renderEntry)}
      {tail.map(({chunk, ids}, index) => {
        const fromEnd = tail.length - index
        return (
          <LazyViewportMount
            key={`chunk:${fromEnd}`}
            cacheKey={`entries:${listKey}:${fromEnd}`}
            blockId={ids[0]}
            groupBlockIds={ids}
            estimatedHeightPx={chunk.length * ENTRY_ESTIMATED_HEIGHT_PX}
            overscanPx={ENTRY_OVERSCAN_PX}
            renderPlaceholder={({reservedHeight}) => <div style={{height: reservedHeight}} aria-hidden/>}
          >
            <div className={className}>{chunk.map(renderEntry)}</div>
          </LazyViewportMount>
        )
      })}
    </div>
  )
}
