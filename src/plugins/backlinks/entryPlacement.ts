/** How a `LazyBlockEntry` holds its place, shared with the list that holds it
 *  first (`LazyBlockEntryList`). */

export const ENTRY_ESTIMATED_HEIGHT_PX = 96
export const ENTRY_OVERSCAN_PX = 600

/** What the lazy mount remembers an entry under. */
export const entryCacheKey = (scopeId: string, blockId: string): string => `backlink:${scopeId}:${blockId}`
