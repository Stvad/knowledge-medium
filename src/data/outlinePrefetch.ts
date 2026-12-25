import type { Block } from '@/data/block'
import { childrenViewIn, type PropertyDisplayScopeLevels } from '@/data/propertyDisplayMode'
import { isCollapsedProp } from '@/data/properties'
import { renderedChildIds } from '@/data/visibleChildren'

/** How many rows from the top of a page have their children read ahead: about
 *  what a tall window mounts, overscan included (`LazyBlockComponent`). */
export const PREFETCHED_ROWS = 64

type ListOf = (parent: Block) => ReturnType<typeof renderedChildIds>

/** Whether the page is on screen elsewhere or was a moment ago, judged by its
 *  first row. The root's list alone does not say so, since the root may have
 *  been a collapsed row of the page being left. Accepted: rows mount lazily, so
 *  a page counts as held with only its first rows read, and one held only
 *  further down is read again. */
const isHeld = (root: Block, listOf: ListOf): boolean => {
  const firstRow = listOf(root).peek()?.[0]
  return firstRow !== undefined && listOf(root.repo.block(firstRow)).status() === 'ready'
}

/** Those of the first {@link PREFETCHED_ROWS} rows, in document order, whose
 *  own lists are not in `lists`. A collapsed row is among them, as its bullet
 *  asks whether it has children; the rows under it are not. */
const rowsWithoutList = (root: Block, lists: ReadonlyMap<string, readonly string[]>): Block[] => {
  const without: Block[] = []
  let rows = 0
  const visitChildren = (parentId: string): void => {
    for (const id of lists.get(parentId) ?? []) {
      if (rows === PREFETCHED_ROWS) return
      rows++
      const row = root.repo.block(id)
      if (!lists.has(id)) without.push(row)
      else if (!row.peekProperty(isCollapsedProp)) visitChildren(id)
    }
  }
  visitChildren(root.id)
  return without
}

/** Reads the child lists the first rows of `root`'s page will ask for, a level
 *  at a time, without waiting for each level to render. A level is one
 *  statement for each display mode among its rows (`blockReads.ts`).
 *
 *  `scope` is the property display of the surface that will draw the page:
 *  under any other the rows ask for different lists than these. Accepted: a
 *  layout that gives its rows a display of its own, as a table does, is read
 *  under the page's, and its rows then read for themselves.
 *
 *  Nothing holds what is read here beyond the handles' own idle time, which
 *  outlasts the mounting of a page; a row that mounts later reads for itself. */
export const prefetchOutline = async (
  root: Block,
  scope: PropertyDisplayScopeLevels,
  signal: AbortSignal,
): Promise<void> => {
  const listOf: ListOf = parent => renderedChildIds(parent, childrenViewIn(scope, parent.peek() ?? null))
  try {
    // The root's own display setting is part of which list it asks for. Not
    // for a row known to be deleted: a load drops the cached tombstone, which
    // tells the layout projection to keep that page out of browser history.
    if (root.peek() === undefined) await root.load()
    if (isHeld(root, listOf)) return
    const lists = new Map<string, readonly string[]>()
    for (let level = [root]; level.length > 0 && !signal.aborted; level = rowsWithoutList(root, lists)) {
      const childIds = await Promise.all(level.map(row => listOf(row).load()))
      level.forEach((row, index) => lists.set(row.id, childIds[index]))
    }
  } catch {
    // The rows ask again as they mount, and report what fails then.
  }
}
