import type { Block } from '@/data/block'
import type { Repo } from '@/data/repo'
import type { BlockData, Tx, Unsubscribe } from '@/data/api'
import { ChangeScope } from '@/data/api'
import { PANEL_STACK_TYPE, PANEL_TYPE } from '@/data/blockTypes'
import { flushPendingEditorContent } from '@/data/pendingEditorContent'
import {
  activePanelIdProp,
  focusedBlockLocationProp,
  isPanelRowMaximized,
  normalizeViewMode,
  panelMaximizedProp,
  panelViewModeProp,
  scrollTopProp,
  topLevelBlockIdProp,
} from '@/data/properties'
import { hasBlockType } from '@/data/properties'
import { keyAtEnd, keyBetween, keysBetween } from '@/data/orderKey'
import { keysImmediatelyAfter } from '@/data/orderKeyPlacement'
import {
  buildLayoutFromSlots,
  collectLeafSlots,
  flattenSlots,
  parseLayout,
  preserveHashQueryParams,
  splitHashRouteAndParams,
  type LayoutSlot,
} from '@/utils/routing'
import { isBlockConfirmedDeleted, panelHistory, writePanelContent } from '@/utils/panelHistory'
import { CallbackSet } from '@/utils/callbackSet'
import { readAheadInPanel } from '@/utils/panelReadAhead'
import { panelRenderScopeId } from '@/utils/renderScope'
import { deleteSubtreeInTx as deleteLayoutRowSubtreeInTx } from '@/data/subtreeDelete'
import { layoutSessionBlockIdForKey, layoutSessionsContainerBlockId } from '@/data/stateBlocks'
import { peekRowProperty } from '@/data/rowProperty'
import { applyPanelUrlFlags, panelUrlFlags, panelUrlFlagsFromRow, samePanelUrlFlags, type PanelUrlFlag } from '@/utils/panelUrlFlags'

export interface ApplyLayoutResult {
  kind: 'applied' | 'cancelled' | 'deferred' | 'empty' | 'ignored' | 'noop' | 'normalized'
}

interface PanelSlot {
  row: BlockData
  blockId: string | undefined
}

interface ReconciliationPlan {
  rowsByTargetIndex: Map<number, PanelSlot>
  rowsToDelete: PanelSlot[]
}

export const isPanelStackRow = (row: Pick<BlockData, 'properties'>): boolean =>
  hasBlockType(row, PANEL_STACK_TYPE)

export const panelBlockId = (row: BlockData): string | undefined =>
  peekRowProperty(row, topLevelBlockIdProp)

const panelViewMode = (row: BlockData): string | undefined =>
  normalizeViewMode(peekRowProperty(row, panelViewModeProp))


/**
 * The pane that takes the WHOLE layout over, or null when every pane renders.
 *
 * This is THE definition of "which pane the user is looking at". Every
 * consumer — the renderer's slot list, navigation's `main`/`active` targets,
 * the global new-node action — derives from it rather than indexing row order,
 * because row order stopped meaning visible order the moment a pane could be
 * flagged away. Three separate consumers each re-derived it and each got it
 * wrong in a different way; two of those shipped as bugs that wrote into a
 * pane the user could not see.
 *
 * Two independent ways a layout solos, and the order matters:
 *  - `canRenderSplit` false (below the mobile breakpoint): the layout ALWAYS
 *    solos, by ACTIVE pane, and the maximize flag is not consulted at all.
 *  - otherwise: the first flagged pane, if any.
 *
 * `canRenderSplit` is threaded from the caller rather than peeked from
 * `window`, so this layer stays testable without stubbing globals.
 */
export const soloPanelRow = (
  panelRows: readonly BlockData[],
  {activePanelId, canRenderSplit}: {activePanelId?: string; canRenderSplit: boolean},
): BlockData | null =>
  canRenderSplit
    ? panelRows.find(isPanelRowMaximized) ?? null
    : panelRows.find(row => row.id === activePanelId) ?? panelRows.at(-1) ?? null

/** The panel rows the user can actually SEE, in layout order — `soloPanelRow`
 *  as a list, for consumers that want to keep indexing. */
export const visiblePanelRows = (
  panelRows: readonly BlockData[],
  options: {activePanelId?: string; canRenderSplit: boolean},
): readonly BlockData[] => {
  const solo = soloPanelRow(panelRows, options)
  return solo ? [solo] : panelRows
}

/** The session's active-panel pointer, read off the layout-session ROW.
 *
 *  Callers that already hold a rows snapshot must use this rather than a
 *  separate property subscription: the pointer and the panel rows are written
 *  in ONE tx, but two subscriptions can deliver them in either order, and any
 *  logic comparing them (which pane is maximized, which pane is active) then
 *  runs against a half-applied commit. */
export const sessionActivePanelId = (row: BlockData | undefined): string | undefined =>
  row && peekRowProperty(row, activePanelIdProp)

/** The session points at a panel row that is not in its subtree. */
const hasDanglingActivePanel = (session: BlockData, rows: readonly BlockData[]): boolean => {
  const activePanelId = sessionActivePanelId(session)
  return activePanelId !== undefined && !rows.some(row => row.id === activePanelId)
}

/** THE layout session's rows, root included — every reader of the
 *  arrangement shares this one handle. Focus and scroll writes on a panel row
 *  do not reload it, so those properties are stale on the rows it returns:
 *  read them off the panel block. */
export const layoutSessionRows = (layoutSessionBlock: Pick<Block, 'id' | 'repo'>) =>
  layoutSessionBlock.repo.query.subtree({id: layoutSessionBlock.id, propertyChildren: 'none', ignorePaneInteraction: true})

export const panelBlockIds = (rows: readonly BlockData[]): string[] =>
  rows.map(panelBlockId).filter((id): id is string => Boolean(id))

/** Group rows by `parentId`, preserving row order within each parent.
 *  Rows without a parent are skipped (we never want an `undefined` bucket). */
const buildChildrenByParent = (rows: readonly BlockData[]): Map<string, BlockData[]> => {
  const childrenByParent = new Map<string, BlockData[]>()
  for (const row of rows) {
    if (!row.parentId) continue
    const children = childrenByParent.get(row.parentId) ?? []
    children.push(row)
    childrenByParent.set(row.parentId, children)
  }
  return childrenByParent
}

/** EVERY panel row in layout order, stacks flattened — including panes that
 *  are not rendered. Named `all` deliberately: indexing this is right for the
 *  projection (the hash describes the whole layout) and wrong for anything
 *  answering "where does the user see / expect this". Three consumers indexed
 *  it as if it were visible order; two shipped as bugs that wrote into a pane
 *  the user could not see. For that question, use `visiblePanelRows` /
 *  `soloPanelRow`. */
export const allPanelRowsInLayoutOrder = (
  rootId: string,
  rows: readonly BlockData[],
): BlockData[] => {
  const childrenByParent = buildChildrenByParent(rows)

  const visit = (row: BlockData): BlockData[] =>
    isPanelStackRow(row)
      ? (childrenByParent.get(row.id) ?? []).flatMap(visit)
      : [row]

  return (childrenByParent.get(rootId) ?? []).flatMap(visit)
}

const firstPanelRowInSlot = (
  row: BlockData,
  childrenByParent: Map<string, BlockData[]>,
): BlockData | undefined => {
  if (!isPanelStackRow(row)) return row
  const children = childrenByParent.get(row.id) ?? []
  for (const child of children) {
    const panel = firstPanelRowInSlot(child, childrenByParent)
    if (panel) return panel
  }
  return undefined
}

const lastPanelRowInSlot = (
  row: BlockData,
  childrenByParent: Map<string, BlockData[]>,
): BlockData | undefined => {
  if (!isPanelStackRow(row)) return row
  const children = childrenByParent.get(row.id) ?? []
  for (let index = children.length - 1; index >= 0; index--) {
    const panel = lastPanelRowInSlot(children[index], childrenByParent)
    if (panel) return panel
  }
  return undefined
}

const adjacentPanelRowInParent = (
  parent: BlockData,
  rowId: string,
  childrenByParent: Map<string, BlockData[]>,
): BlockData | undefined => {
  const siblings = childrenByParent.get(parent.id) ?? []
  const index = siblings.findIndex(sibling => sibling.id === rowId)
  if (index < 0) return undefined

  for (let nextIndex = index + 1; nextIndex < siblings.length; nextIndex++) {
    const panel = firstPanelRowInSlot(siblings[nextIndex], childrenByParent)
    if (panel) return panel
  }

  for (let prevIndex = index - 1; prevIndex >= 0; prevIndex--) {
    const panel = lastPanelRowInSlot(siblings[prevIndex], childrenByParent)
    if (panel) return panel
  }

  return undefined
}

const nextActivePanelAfterClose = (
  row: BlockData,
  parent: BlockData | null,
  rowsBeforeDelete: readonly BlockData[],
): string | undefined => {
  const rowsById = new Map(rowsBeforeDelete.map(row => [row.id, row]))
  const childrenByParent = buildChildrenByParent(rowsBeforeDelete)
  let childId = row.id
  let container = parent

  while (container) {
    const sibling = adjacentPanelRowInParent(container, childId, childrenByParent)
    if (sibling) return sibling.id
    if (!isPanelStackRow(container)) return undefined
    childId = container.id
    container = container.parentId ? rowsById.get(container.parentId) ?? null : null
  }

  return undefined
}

const stackAncestorIdsEmptiedByClose = (
  row: BlockData,
  parent: BlockData | null,
  rowsBeforeDelete: readonly BlockData[],
): string[] => {
  const rowsById = new Map(rowsBeforeDelete.map(row => [row.id, row]))
  const childrenByParent = buildChildrenByParent(rowsBeforeDelete)
  const stackIds: string[] = []
  let removedChildId = row.id
  let container = parent

  while (container && isPanelStackRow(container)) {
    const remainingChildren = (childrenByParent.get(container.id) ?? [])
      .filter(child => child.id !== removedChildId)
    if (remainingChildren.length > 0) break

    stackIds.push(container.id)
    removedChildId = container.id
    container = container.parentId ? rowsById.get(container.parentId) ?? null : null
  }

  return stackIds
}

const activePanelIdAfterReconcile = (
  activePanelId: unknown,
  rootId: string,
  currentRows: readonly BlockData[],
  finalRows: readonly BlockData[],
): string | undefined => {
  if (typeof activePanelId !== 'string') return undefined

  const finalPanels = allPanelRowsInLayoutOrder(rootId, finalRows)
  const finalPanelIds = new Set(finalPanels.map(row => row.id))
  if (finalPanelIds.has(activePanelId)) return activePanelId

  const currentPanels = allPanelRowsInLayoutOrder(rootId, currentRows)
  const activeIndex = currentPanels.findIndex(row => row.id === activePanelId)
  if (activeIndex >= 0) {
    for (let index = activeIndex + 1; index < currentPanels.length; index++) {
      const id = currentPanels[index].id
      if (finalPanelIds.has(id)) return id
    }

    for (let index = activeIndex - 1; index >= 0; index--) {
      const id = currentPanels[index].id
      if (finalPanelIds.has(id)) return id
    }
  }

  return undefined
}

// URL-borne sublayout columns (the parenthesized grammar) can't be
// materialized as panel rows yet — not implemented; the grammar parses and
// round-trips them so deeper layouts become a data-model change later. Degrade
// them at the URL boundary to their flattened leaves so an inbound hash
// like `#ws/(a/b)` never crashes bootstrap: a sublayout inside a column
// splices its leaves into that column's stack; a column that IS a
// sublayout becomes a stack of its leaves (or a plain leaf if single).
const hasSublayoutSlots = (slots: readonly LayoutSlot[]): boolean =>
  slots.some(slot =>
    slot.kind === 'sublayout' ||
    (slot.kind === 'stack' && hasSublayoutSlots(slot.children)))

const degradeSublayoutSlots = (slots: readonly LayoutSlot[]): LayoutSlot[] =>
  slots.flatMap((slot): LayoutSlot[] => {
    if (slot.kind === 'leaf') return [slot]
    const leaves = collectLeafSlots([slot])
    if (leaves.length === 0) return []
    if (leaves.length === 1) return [leaves[0]]
    return [{kind: 'stack' as const, children: leaves}]
  })

// Leaves compare blockId + viewMode + maximized + active, per `strictness`:
// - 'exact' (default): full context equality.
// - 'ignore-active': everything but the active flag — classifies an
//   active-only diff (replace-not-push in the projection). `maximized` is
//   deliberately NOT ignored here: maximizing is a real arrangement change
//   and earns its own history entry, so Back un-maximizes (design §4.4).
// - 'topology': kind + blockId only — routes context-only inbound diffs
//   away from destructive materialization.
// Only registered flags in `rest` participate; unknown entries live in the URL alone.
type SlotComparisonStrictness = 'exact' | 'ignore-active' | 'topology'

const sameLayoutSlots = (
  left: readonly LayoutSlot[],
  right: readonly LayoutSlot[],
  strictness: SlotComparisonStrictness = 'exact',
  flags: readonly PanelUrlFlag[] = [],
): boolean =>
  left.length === right.length && left.every((slot, index) => {
    const other = right[index]
    if (!other || slot.kind !== other.kind) return false
    if (slot.kind === 'leaf' && other.kind === 'leaf') {
      if (slot.blockId !== other.blockId) return false
      if (strictness === 'topology') return true
      return samePanelUrlFlags(slot.rest, other.rest, flags) &&
        slot.viewMode === other.viewMode &&
        (slot.maximized === true) === (other.maximized === true) &&
        (strictness === 'ignore-active' || (slot.active === true) === (other.active === true))
    }
    if (slot.kind === 'stack' && other.kind === 'stack') return sameLayoutSlots(slot.children, other.children, strictness, flags)
    if (slot.kind === 'sublayout' && other.kind === 'sublayout') return sameLayoutSlots(slot.columns, other.columns, strictness, flags)
    return false
  })

/** How many panes render each block id, for comparing two layouts by
 *  occurrence rather than by leaf position (see `leavingDeletedBlock`). */
const countLeavesByBlockId = (slots: readonly LayoutSlot[]): Map<string, number> => {
  const counts = new Map<string, number>()
  for (const leaf of collectLeafSlots(slots)) {
    counts.set(leaf.blockId, (counts.get(leaf.blockId) ?? 0) + 1)
  }
  return counts
}

// Unknown context entries (`rest`) have no row representation — they live
// only in the URL. When a hash is rebuilt from rows (outbound writes,
// inbound canonicalization), carry the current hash's rest entries onto the
// rebuilt leaves, matched by leaf position; skipped entirely when the leaf
// sequences don't line up (a real layout change owns its own history entry).
const withRestFromUrl = (
  urlSlots: readonly LayoutSlot[],
  rowSlots: readonly LayoutSlot[],
  flags: readonly PanelUrlFlag[],
): readonly LayoutSlot[] => {
  const urlLeaves = collectLeafSlots(urlSlots)
  const rowLeaves = collectLeafSlots(rowSlots)
  const aligned = urlLeaves.length === rowLeaves.length && urlLeaves.every((leaf, index) => {
    const other = rowLeaves[index]
    return leaf.kind === 'leaf' && other.kind === 'leaf' && leaf.blockId === other.blockId
  })
  if (!aligned || !urlLeaves.some(leaf => leaf.kind === 'leaf' && leaf.rest !== undefined)) {
    return rowSlots
  }
  const ownedKeys = new Set(flags.map(flag => flag.key))
  let leafIndex = 0
  const walk = (slots: readonly LayoutSlot[]): LayoutSlot[] => slots.map(slot => {
    if (slot.kind === 'stack') return {kind: 'stack', children: walk(slot.children)}
    if (slot.kind === 'sublayout') return {kind: 'sublayout', columns: walk(slot.columns)}
    const source = urlLeaves[leafIndex++]
    const unknownEntries = (source.rest ?? []).filter(entry => !ownedKeys.has(entry.split('=')[0]))
    const rest = [...(slot.rest ?? []), ...unknownEntries].sort()
    return rest.length ? {...slot, rest} : slot
  })
  return walk(rowSlots)
}

export const layoutSlotsFromRows = (
  rootId: string,
  rows: readonly BlockData[],
  flags: readonly PanelUrlFlag[] = [],
): LayoutSlot[] => {
  const childrenByParent = buildChildrenByParent(rows)
  // Subtree reads include the root (query.subtree is includeRoot,
  // loadSubtreeRowsInTx pushes it), so the session's active-panel pointer
  // is readable right off `rows` — no separate load.
  const activePanelId = sessionActivePanelId(rows.find(row => row.id === rootId))

  const visit = (row: BlockData): LayoutSlot | null => {
    if (isPanelStackRow(row)) {
      const children = (childrenByParent.get(row.id) ?? [])
        .map(visit)
        .filter((slot): slot is LayoutSlot => Boolean(slot))
      // Normalize degenerate stacks: a singleton stack IS its child and an
      // empty stack is nothing. This keeps rows-with-singleton-stack equal
      // to the leaf hash (no destructive un-stack reconcile on reload — the
      // stack row survives silently and insertSidebarStackedPanel can still
      // join it) and keeps `//` empty segments out of the built hash.
      if (children.length === 0) return null
      if (children.length === 1) return children[0]
      return {kind: 'stack', children}
    }
    const blockId = panelBlockId(row)
    if (!blockId) return null
    const viewMode = panelViewMode(row)
    const rest = panelUrlFlagsFromRow(row, flags)
    return {
      kind: 'leaf',
      blockId,
      ...(viewMode !== undefined ? {viewMode} : {}),
      ...(rest.length ? {rest} : {}),
      ...(isPanelRowMaximized(row) ? {maximized: true} : {}),
      ...(row.id === activePanelId ? {active: true} : {}),
    }
  }

  return (childrenByParent.get(rootId) ?? [])
    .map(visit)
    .filter((slot): slot is LayoutSlot => Boolean(slot))
}

export const layoutBlockIdsFromRows = (rootId: string, rows: readonly BlockData[]): string[] =>
  flattenSlots(layoutSlotsFromRows(rootId, rows))

const loadSubtreeRowsInTx = async (
  tx: Tx,
  root: BlockData,
): Promise<BlockData[]> => {
  const rows: BlockData[] = [root]
  const visit = async (parentId: string): Promise<void> => {
    const children = await tx.childrenOf(parentId, root.workspaceId, {propertyChildren: 'none'})
    for (const child of children) {
      rows.push(child)
      await visit(child.id)
    }
  }
  await visit(root.id)
  return rows
}

const lcsMatches = (
  current: readonly PanelSlot[],
  targetBlockIds: readonly string[],
): Array<{currentIndex: number; targetIndex: number}> => {
  const table: number[][] = Array.from(
    {length: current.length + 1},
    () => Array.from({length: targetBlockIds.length + 1}, () => 0),
  )

  for (let i = current.length - 1; i >= 0; i--) {
    for (let j = targetBlockIds.length - 1; j >= 0; j--) {
      table[i][j] = current[i].blockId === targetBlockIds[j]
        ? table[i + 1][j + 1] + 1
        : Math.max(table[i + 1][j], table[i][j + 1])
    }
  }

  const matches: Array<{currentIndex: number; targetIndex: number}> = []
  let i = 0
  let j = 0
  while (i < current.length && j < targetBlockIds.length) {
    if (current[i].blockId === targetBlockIds[j]) {
      matches.push({currentIndex: i, targetIndex: j})
      i++
      j++
    } else if (table[i + 1][j] >= table[i][j + 1]) {
      i++
    } else {
      j++
    }
  }
  return matches
}

const planReconciliation = (
  current: readonly PanelSlot[],
  targetBlockIds: readonly string[],
): ReconciliationPlan => {
  const rowsByTargetIndex = new Map<number, PanelSlot>()
  const matches = lcsMatches(current, targetBlockIds)
  const usedCurrent = new Set<number>()

  for (const match of matches) {
    rowsByTargetIndex.set(match.targetIndex, current[match.currentIndex])
    usedCurrent.add(match.currentIndex)
  }

  for (let targetIndex = 0; targetIndex < targetBlockIds.length; targetIndex++) {
    if (rowsByTargetIndex.has(targetIndex)) continue
    const exactIndex = current.findIndex((slot, currentIndex) =>
      !usedCurrent.has(currentIndex) && slot.blockId === targetBlockIds[targetIndex])
    if (exactIndex >= 0) {
      rowsByTargetIndex.set(targetIndex, current[exactIndex])
      usedCurrent.add(exactIndex)
    }
  }

  for (let targetIndex = 0; targetIndex < targetBlockIds.length; targetIndex++) {
    if (rowsByTargetIndex.has(targetIndex)) continue
    const reusableIndex = current.findIndex((_, currentIndex) => !usedCurrent.has(currentIndex))
    if (reusableIndex >= 0) {
      rowsByTargetIndex.set(targetIndex, current[reusableIndex])
      usedCurrent.add(reusableIndex)
    }
  }

  const rowsToDelete = current.filter((_, currentIndex) => !usedCurrent.has(currentIndex))
  return {rowsByTargetIndex, rowsToDelete}
}

export const createPanelRowInTx = async (
  repo: Repo,
  tx: Tx,
  args: {
    workspaceId: string
    parentId: string
    orderKey: string
    blockId: string
    viewMode?: string
    maximized?: boolean
  },
): Promise<string> => {
  const id = await tx.create({
    workspaceId: args.workspaceId,
    parentId: args.parentId,
    orderKey: args.orderKey,
    content: args.blockId,
    properties: {
      [topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode(args.blockId),
      [scrollTopProp.name]: scrollTopProp.codec.encode(0),
      ...(args.viewMode !== undefined
        ? {[panelViewModeProp.name]: panelViewModeProp.codec.encode(args.viewMode)}
        : {}),
      ...(args.maximized
        ? {[panelMaximizedProp.name]: panelMaximizedProp.codec.encode(true)}
        : {}),
    },
  })
  // The focus seed needs the per-pane scope, which needs the row id `create`
  // just minted — written as a second op in the SAME tx.
  await tx.setProperty(id, focusedBlockLocationProp, {
    blockId: args.blockId,
    renderScopeId: panelRenderScopeId(id, args.blockId),
  })
  await repo.addTypeInTx(tx, id, PANEL_TYPE)
  return id
}

export const createPanelStackRowInTx = async (
  repo: Repo,
  tx: Tx,
  args: {
    workspaceId: string
    parentId: string
    orderKey: string
  },
): Promise<string> => {
  const id = await tx.create({
    workspaceId: args.workspaceId,
    parentId: args.parentId,
    orderKey: args.orderKey,
    content: 'sidebar-stack',
    properties: {},
  })
  await repo.addTypeInTx(tx, id, PANEL_STACK_TYPE)
  return id
}

export const insertPanelRow = async (
  repo: Repo,
  layoutSessionBlock: Block,
  blockId: string,
  options: {afterPanelId?: string} = {},
): Promise<string> =>
  repo.tx(async tx => {
    const parent = await tx.get(layoutSessionBlock.id)
    if (!parent) throw new Error(`insertPanelRow: layout session block ${layoutSessionBlock.id} not found`)
    await clearMaximizedPanelsInTx(tx, parent)

    const siblings = await tx.childrenOf(layoutSessionBlock.id, parent.workspaceId, {propertyChildren: 'none'})
    const sourceIndex = options.afterPanelId
      ? siblings.findIndex(row => row.id === options.afterPanelId)
      : -1
    // Insert the new panel EXACTLY after the source panel (between it and its
    // next sibling), breaking a tie by re-keying the run when the source panel
    // shares an order_key with its next sibling (#198/#182). Non-tie inputs
    // reduce to the previous keyBetween bounds.
    const orderKey = sourceIndex >= 0
      ? (await keysImmediatelyAfter(tx, layoutSessionBlock.id, siblings, sourceIndex, 1))[0]
      : keyAtEnd(siblings.at(-1)?.orderKey ?? null)

    const panelId = await createPanelRowInTx(repo, tx, {
      workspaceId: parent.workspaceId,
      parentId: layoutSessionBlock.id,
      orderKey,
      blockId,
    })
    await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, panelId)
    return panelId
  }, {scope: ChangeScope.UiState, description: 'insert panel row'})

const insertPanelAtStartOfStackInTx = async (
  repo: Repo,
  tx: Tx,
  args: {
    workspaceId: string
    stackId: string
    blockId: string
  },
): Promise<string> => {
  const children = await tx.childrenOf(args.stackId, args.workspaceId, {propertyChildren: 'none'})
  const orderKey = keyBetween(null, children[0]?.orderKey ?? null)
  return createPanelRowInTx(repo, tx, {
    workspaceId: args.workspaceId,
    parentId: args.stackId,
    orderKey,
    blockId: args.blockId,
  })
}

export const insertSidebarStackedPanel = async (
  repo: Repo,
  layoutSessionBlock: Block,
  blockId: string,
  options: {sourcePanelId?: string} = {},
): Promise<string> =>
  repo.tx(async tx => {
    const parent = await tx.get(layoutSessionBlock.id)
    if (!parent) throw new Error(`insertSidebarStackedPanel: layout session block ${layoutSessionBlock.id} not found`)
    await clearMaximizedPanelsInTx(tx, parent)

    if (options.sourcePanelId) {
      const source = await tx.get(options.sourcePanelId)
      const sourceParent = source?.parentId ? await tx.get(source.parentId) : null
      if (source && sourceParent && isPanelStackRow(sourceParent)) {
        const panelId = await insertPanelAtStartOfStackInTx(repo, tx, {
          workspaceId: parent.workspaceId,
          stackId: sourceParent.id,
          blockId,
        })
        await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, panelId)
        return panelId
      }

      if (source?.parentId === layoutSessionBlock.id) {
        const topLevelSiblings = await tx.childrenOf(layoutSessionBlock.id, parent.workspaceId, {propertyChildren: 'none'})
        const sourceIndex = topLevelSiblings.findIndex(row => row.id === source.id)
        const rightSibling = sourceIndex >= 0 ? topLevelSiblings[sourceIndex + 1] : undefined
        if (rightSibling && isPanelStackRow(rightSibling)) {
          const panelId = await insertPanelAtStartOfStackInTx(repo, tx, {
            workspaceId: parent.workspaceId,
            stackId: rightSibling.id,
            blockId,
          })
          await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, panelId)
          return panelId
        }

        const stackOrderKey = rightSibling
          ? rightSibling.orderKey
          : keyAtEnd(source.orderKey)
        const stackId = await createPanelStackRowInTx(repo, tx, {
          workspaceId: parent.workspaceId,
          parentId: layoutSessionBlock.id,
          orderKey: stackOrderKey,
        })
        if (rightSibling) {
          const [, rightOrderKey] = keysBetween(null, null, 2)
          await tx.move(rightSibling.id, {parentId: stackId, orderKey: rightOrderKey})
        }
        const panelId = await insertPanelAtStartOfStackInTx(repo, tx, {
          workspaceId: parent.workspaceId,
          stackId,
          blockId,
        })
        await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, panelId)
        return panelId
      }
    }

    const siblings = await tx.childrenOf(layoutSessionBlock.id, parent.workspaceId, {propertyChildren: 'none'})
    const previous = siblings.at(-1)
    const stackId = await createPanelStackRowInTx(repo, tx, {
      workspaceId: parent.workspaceId,
      parentId: layoutSessionBlock.id,
      orderKey: keyAtEnd(previous?.orderKey ?? null),
    })
    const panelId = await insertPanelAtStartOfStackInTx(repo, tx, {
      workspaceId: parent.workspaceId,
      stackId,
      blockId,
    })
    await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, panelId)
    return panelId
  }, {scope: ChangeScope.UiState, description: 'insert sidebar stack panel'})


export const activatePanelRowInTx = async (
  tx: Tx,
  layoutSessionBlockId: string,
  panelId: string,
): Promise<boolean> => {
  const layoutSession = await tx.get(layoutSessionBlockId)
  const row = await tx.get(panelId)
  if (!layoutSession || layoutSession.deleted || !row || row.deleted) return false
  const alreadyActive = layoutSession.properties[activePanelIdProp.name] === panelId

  let parentId = row.parentId
  while (parentId) {
    if (parentId === layoutSessionBlockId) {
      if (!alreadyActive) {
        await tx.setProperty(layoutSessionBlockId, activePanelIdProp, panelId)
      }
      return true
    }

    const parent = await tx.get(parentId)
    if (!parent || parent.deleted || !isPanelStackRow(parent)) return false
    parentId = parent.parentId
  }

  return false
}

/** Whether the loaded rows show `panelId` live in the layout session and active
 *  there. Synchronous, so that no write is requested between this and the
 *  caller's `hasWriteInFlight`. */
const isLoadedAsActive = (repo: Repo, layoutSessionBlockId: string, panelId: string): boolean => {
  if (repo.block(layoutSessionBlockId).peek()?.properties[activePanelIdProp.name] !== panelId) return false
  let parentId = repo.block(panelId).peek()?.parentId
  while (parentId && parentId !== layoutSessionBlockId) {
    const parent = repo.block(parentId).peek()
    if (!parent || !isPanelStackRow(parent)) return false
    parentId = parent.parentId
  }
  return parentId === layoutSessionBlockId
}

export const activatePanelRow = async (
  repo: Repo,
  layoutSessionBlockId: string,
  panelId: string,
): Promise<boolean> => {
  // Every press inside a panel asks, and most find it active. The cache answers
  // only while no write is in flight: one may be activating another panel.
  if (!repo.hasWriteInFlight && isLoadedAsActive(repo, layoutSessionBlockId, panelId)) return true
  let activated = false
  await repo.tx(async tx => {
    activated = await activatePanelRowInTx(tx, layoutSessionBlockId, panelId)
  }, {scope: ChangeScope.UiState, description: 'activate panel'})
  return activated
}

/** Walk up from a panel row through any enclosing stack rows to the layout
 *  session row that owns them. Null when the chain is broken (a detached or
 *  mid-delete row). Pass `parent` when the caller already read it, so the
 *  first hop isn't fetched twice. */
const layoutSessionRowOf = async (
  tx: Tx,
  row: BlockData,
  parent?: BlockData | null,
): Promise<BlockData | null> => {
  let current = parent === undefined
    ? (row.parentId ? await tx.get(row.parentId) : null)
    : parent
  while (current && isPanelStackRow(current)) {
    current = current.parentId ? await tx.get(current.parentId) : null
  }
  return current
}

/**
 * Whether maximizing would actually hide anything — the ONE statement of the
 * rule, shared by both writers of the flag and mirrored by the renderer's
 * `PanelControls.canMaximize`.
 *
 * Two independent reasons it might not, and they now carry different weight:
 *
 *  - `canRenderSplit` false (a viewport below the mobile breakpoint, where
 *    `LayoutRenderer` ignores the flag) is the load-bearing one. Rows SYNC, so
 *    a flag planted where it does nothing hides panes on a wider viewport
 *    later with no gesture behind it.
 *  - `panelCount > 1` is now hygiene rather than a guard against a named
 *    failure. Its original harms have all been closed since: a lone flagged
 *    pane renders identically, DOES get a restore button (`PanelRenderer`
 *    shows it whenever the row is flagged), and cannot swallow the next pane
 *    opened (both insert paths clear first). It stays because a flag that
 *    means nothing is still worth not writing.
 *
 * The maximize action is keyboard-dispatchable on surfaces the chrome button
 * never appears on, which is how these states were reachable at all.
 *
 * `canRenderSplit` is threaded from the caller rather than peeked from
 * `window` here, so this layer stays testable without stubbing globals.
 */
export const maximizeWouldHideSomething = (
  panelCount: number,
  canRenderSplit: boolean,
): boolean => panelCount > 1 && canRenderSplit

/** The panel rows of the session that owns `panelId`, or null when `panelId`
 *  is not a live panel row reachable from a layout session.
 *
 *  The `PANEL_TYPE` gate is load-bearing, not defensive tidiness: without it
 *  the ancestor walk happily accepts ANY block, so a caller handing over a
 *  non-panel id (a bare ui-state block on a surface with no `panelId`) would
 *  recursively load that block's entire subtree inside the tx and then write
 *  layout properties onto a user's page block. */
const sessionPanelRowsInTx = async (
  tx: Tx,
  panelId: string,
  userId: string,
): Promise<{session: BlockData; panelRows: BlockData[]} | null> => {
  const row = await tx.get(panelId)
  if (!row || row.deleted || !hasBlockType(row, PANEL_TYPE)) return null
  const session = await layoutSessionRowOf(tx, row)
  if (!session) return null
  // The ancestor walk finds *a* non-stack block; that is not evidence it found
  // a layout session. A correctly-tagged panel row re-parented under an
  // ordinary block by a raw sync/bridge write would hand back that block, and
  // we would then write `activePanelIdProp` onto a user's page and treat its
  // other children as panes.
  //
  // A subtree-membership check does NOT catch that — it starts the traversal
  // at the block the walk returned, so the panel is always a member and the
  // check passes vacuously. Verify the ancestor's IDENTITY instead: layout
  // sessions are children of the deterministic `layout-sessions` container.
  if (session.parentId !== layoutSessionsContainerBlockId(session.workspaceId, userId)) {
    return null
  }
  const panelRows = allPanelRowsInLayoutOrder(session.id, await loadSubtreeRowsInTx(tx, session))
  return {session, panelRows}
}

/**
 * Toggle the maximize flag on `panelId`, exclusively: every other row in the
 * session is cleared in the SAME tx, which also repairs a multi-`max` state
 * that a hand-crafted URL reconciled in.
 *
 * The maximized pane is also made active, in the same tx. Maximize is the
 * first configuration where the active pane can be INVISIBLE while keyboard
 * dispatch still targets it, and doing it here means the common gesture never
 * relies on `LayoutRenderer`'s inbound coercion effect (which exists for the
 * URL/Back/snapshot arrivals that have no gesture at all).
 *
 * Turning the flag ON is refused unless `maximizeWouldHideSomething`; turning
 * it OFF is always allowed, so a flag is never stuck.
 *
 * Returns the resulting flag, or null when the call was refused.
 */
export const togglePanelMaximized = async (
  repo: Repo,
  panelId: string,
  {canRenderSplit = true}: {canRenderSplit?: boolean} = {},
): Promise<boolean | null> => {
  let result: boolean | null = null
  await repo.tx(async tx => {
    const found = await sessionPanelRowsInTx(tx, panelId, repo.user.id)
    if (!found) return
    const {session, panelRows} = found

    const next = !isPanelRowMaximized(panelRows.find(row => row.id === panelId)!)
    if (next && !maximizeWouldHideSomething(panelRows.length, canRenderSplit)) return

    for (const other of panelRows) {
      const wanted = other.id === panelId && next
      if (isPanelRowMaximized(other) === wanted) continue
      await tx.setProperty(other.id, panelMaximizedProp, wanted)
    }
    if (next) await activatePanelRowInTx(tx, session.id, panelId)
    result = next
  }, {scope: ChangeScope.UiState, description: 'toggle panel maximize'})
  return result
}

/**
 * Prepare `panelId` to become the maximized pane for a gesture that sets the
 * flag inside SOMEONE ELSE'S transaction — `navigateInPanel`'s `maximized`
 * option, whose writer (`setPanelMaximizedInTx`) lives below this module and
 * cannot enumerate a session's rows.
 *
 * Clears every OTHER row's flag — but only when maximizing would hide
 * anything (`maximizeWouldHideSomething`) — so the caller's own write lands
 * exclusively.
 *
 * Returns whether this call NEEDS a follow-up `maximized: true` write — true
 * only when maximizing is warranted AND the flag was not already set. In the
 * other cases the flag is already whatever it should be, so the caller omits
 * the key and leaves it alone.
 *
 * Deliberately NOT an ownership signal. It once fed a record of "which
 * maximize is mine to undo later", which desynchronized five different ways
 * because the flag has six writers and only one maintained the record; the
 * video-notes close now un-maximizes unconditionally and keeps no memory. If a
 * future caller wants attribution, store the provenance ON the row next to the
 * flag so no writer can change one without the other — do not rebuild a
 * side-record from this return value.
 *
 * A REFUSAL WRITES NOTHING — the same meaning `togglePanelMaximized` gives it,
 * and the reason the clear is gated rather than unconditional. Clearing on a
 * decline reads like harmless hygiene and is not: it destroys a maximize the
 * user deliberately set. Narrow a two-pane window below the breakpoint (where
 * the flag is ignored) and enter notes view, and an unconditional clear would
 * drop the maximize set on the wide layout — restored by nothing, since the
 * matching close can only clear.
 *
 * Writes nothing when no other pane is flagged either — the overwhelmingly
 * common case — so it costs no row change, and therefore no projection push,
 * leaving the caller's own tx as the single history entry. When another pane
 * IS flagged this runs its own tx and a maximize diff pushes, so the gesture
 * costs two browser-history entries with a half-applied state between them.
 * That needs flag ≠ gesture pane, which an inbound `;max` link produces on its
 * own (the pointer seeds elsewhere) — not just a hand-crafted multi-`max`
 * hash — and clearing the stale flag is worth the extra entry.
 */
export const prepareExclusiveMaximize = async (
  repo: Repo,
  panelId: string,
  {canRenderSplit = true}: {canRenderSplit?: boolean} = {},
): Promise<boolean> => {
  let needsWrite = false
  await repo.tx(async tx => {
    const found = await sessionPanelRowsInTx(tx, panelId, repo.user.id)
    if (!found) return
    if (!maximizeWouldHideSomething(found.panelRows.length, canRenderSplit)) return
    needsWrite = !isPanelRowMaximized(found.panelRows.find(row => row.id === panelId)!)
    for (const other of found.panelRows) {
      if (other.id === panelId || !isPanelRowMaximized(other)) continue
      await tx.setProperty(other.id, panelMaximizedProp, false)
    }
  }, {scope: ChangeScope.UiState, description: 'clear other maximized panes'})
  return needsWrite
}

/**
 * Clear every maximize flag in a layout session.
 *
 * Opening a pane is an explicit "show me two things" gesture, so it is also an
 * arrangement change: a maximize left standing would render the new pane
 * INVISIBLE (`LayoutRenderer` renders the maximized slot alone) while the
 * insert path still points `activePanelIdProp` at it — and the maximized
 * pane's active-panel coercion would then steal that back. Callers that write
 * editor state onto the new pane (daily-note quick capture) would be writing
 * into something that never mounts.
 */
const clearMaximizedPanelsInTx = async (
  tx: Tx,
  session: BlockData,
): Promise<void> => {
  const rows = allPanelRowsInLayoutOrder(session.id, await loadSubtreeRowsInTx(tx, session))
  for (const row of rows) {
    if (!isPanelRowMaximized(row)) continue
    await tx.setProperty(row.id, panelMaximizedProp, false)
  }
}

export const deletePanelRow = async (
  repo: Repo,
  panelId: string,
): Promise<void> => {
  flushPendingEditorContent()
  await repo.tx(async tx => {
    const row = await tx.get(panelId)
    if (!row) return
    const parent = row.parentId ? await tx.get(row.parentId) : null
    const layoutSession = await layoutSessionRowOf(tx, row, parent)
    const rowsBeforeDelete = layoutSession
      ? await loadSubtreeRowsInTx(tx, layoutSession)
      : []
    const stackIdsToDelete = stackAncestorIdsEmptiedByClose(row, parent, rowsBeforeDelete)
    const deletingActivePanel = layoutSession?.properties[activePanelIdProp.name] === panelId
    const nextActivePanelId = deletingActivePanel
      ? nextActivePanelAfterClose(row, parent, rowsBeforeDelete)
      : undefined
    // Subtree deletes (docs/properties-as-blocks-migration.html §9): panel
    // rows are UiState property hosts — in a flipped workspace their bags
    // materialize as hidden field/value
    // children, and a bare tx.delete would strand those live under the
    // tombstone (still indexed/uploaded).
    await deleteLayoutRowSubtreeInTx(tx, panelId)
    for (const stackId of stackIdsToDelete) {
      await deleteLayoutRowSubtreeInTx(tx, stackId)
    }
    if (deletingActivePanel && layoutSession) {
      await tx.setProperty(layoutSession.id, activePanelIdProp, nextActivePanelId)
    }
  }, {scope: ChangeScope.UiState, description: 'close panel'})
  // Clear in-memory history only after the tx committed — a rollback must
  // leave the row's history intact with the row.
  panelHistory.clear(panelId)
}

/** Thrown inside reconcilePanelRows' tx to ABORT it when the caller was
 *  cancelled mid-transaction — the throw rolls every row write back (same
 *  rollback contract as any in-tx throw; see the panelHistory note below).
 *  applyCurrentLayoutUrl catches it and folds it into {kind: 'cancelled'}. */
class ReconcileCancelled extends Error {
  constructor() {
    super('reconcilePanelRows: cancelled')
  }
}

export const reconcilePanelRows = async (
  repo: Repo,
  layoutSessionBlock: Block,
  targetSlotsOrBlockIds: readonly (LayoutSlot | string)[],
  /** Checked at the tx's entry and exits; a mid-tx cancellation ABORTS the
   *  whole reconcile (rows roll back) via ReconcileCancelled. */
  isCancelled?: () => boolean,
  /** The session subtree if the caller already loaded it, so the no-op check
   *  costs no extra read. */
  knownRows?: readonly BlockData[],
): Promise<{changed: boolean}> => {
  const flags = panelUrlFlags(repo)
  const targetSlots: LayoutSlot[] = targetSlotsOrBlockIds.map(slot =>
    typeof slot === 'string' ? {kind: 'leaf', blockId: slot} : slot,
  )

  // A no-op reconcile must not open a tx (its journal writes are
  // unconditional). 'exact' slot equality covers the per-leaf pass below;
  // a dangling active pointer is the one write 'exact' cannot see.
  // This read is the query cache, not the write lock, so any write in flight
  // on the database (a transaction, a sync materialization) disqualifies it:
  // a Back navigation racing an uncommitted layout write would otherwise be
  // skipped as already applied, and that write's outbound projection would
  // then push its layout over the user's URL. Rows that differ reach the tx,
  // which re-reads under the lock.
  const preRows = knownRows ?? await layoutSessionRows(layoutSessionBlock).load()
  const preParent = preRows.find(row => row.id === layoutSessionBlock.id)
  if (preParent && !repo.hasWriteInFlight) {
    if (
      !hasDanglingActivePanel(preParent, preRows) &&
      sameLayoutSlots(layoutSlotsFromRows(layoutSessionBlock.id, preRows, flags), targetSlots, 'exact', flags)
    ) {
      return {changed: false}
    }
  }

  const targetBlockIds = flattenSlots(targetSlots)
  const deletedPanelRowIds: string[] = []
  // panelHistory is NON-transactional, so nothing inside the tx may mutate
  // it — an abort (routine via the cancellation checks, or any throw)
  // must have nothing to undo. The content-swap path PEEKS the would-be
  // destination for its in-tx row writes and STAGES the real store
  // mutation here; effects run only after the tx commits (row deletes
  // already follow this pattern via the post-commit clear below), and each
  // commit is ref-CAS'd against the state captured at peek time so a
  // concurrent navigation that landed mid-tx wins (see commitUrlNavigation).
  const stagedHistoryEffects: (() => void)[] = []

  const runTx = async (): Promise<boolean> => repo.tx(async tx => {
    if (isCancelled?.()) throw new ReconcileCancelled()
    const parent = await tx.get(layoutSessionBlock.id)
    if (!parent) throw new Error(`reconcilePanelRows: layout session block ${layoutSessionBlock.id} not found`)

    const currentRows = await loadSubtreeRowsInTx(tx, parent)
    const activePanelId = sessionActivePanelId(parent)
    const currentLayoutSlots = layoutSlotsFromRows(layoutSessionBlock.id, currentRows, flags)

    // ── Targeted context pass ──
    // Topology-equal targets (same kinds + block ids) must NEVER take the
    // destructive materialization below: real sessions always have an
    // active panel, so any inbound hash without `;active` (old bookmark,
    // shared link) would otherwise re-key rows via tx.move (junk UiState
    // uploads) and un-stack singleton stacks. Context diffs are applied surgically.
    const targetLeaves = collectLeafSlots(targetSlots)
    const currentLeafRows = allPanelRowsInLayoutOrder(layoutSessionBlock.id, currentRows)
      .filter(row => panelBlockId(row) !== undefined)
    if (
      sameLayoutSlots(currentLayoutSlots, targetSlots, 'topology') &&
      currentLeafRows.length === targetLeaves.length
    ) {
      let wrote = false
      let urlActiveRowId: string | undefined
      for (let index = 0; index < currentLeafRows.length; index++) {
        const row = currentLeafRows[index]
        const leaf = targetLeaves[index]
        if (leaf.kind !== 'leaf') continue
        if (await applyPanelUrlFlags(tx, row, leaf.rest, flags)) wrote = true
        if (panelViewMode(row) !== leaf.viewMode) {
          await tx.setProperty(row.id, panelViewModeProp, leaf.viewMode)
          wrote = true
        }
        if (isPanelRowMaximized(row) !== (leaf.maximized === true)) {
          await tx.setProperty(row.id, panelMaximizedProp, leaf.maximized === true)
          wrote = true
        }
        if (leaf.active && urlActiveRowId === undefined) urlActiveRowId = row.id
      }
      if (urlActiveRowId !== undefined) {
        if (urlActiveRowId !== activePanelId) {
          await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, urlActiveRowId)
          wrote = true
        }
      } else if (hasDanglingActivePanel(parent, currentRows)) {
        // Stale-pointer hygiene: a dangling active id is cleared. Not counted
        // as a layout change.
        await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, undefined)
      }
      if (isCancelled?.()) throw new ReconcileCancelled()
      return wrote
    }

    const repairActivePanelId = async (finalRows: readonly BlockData[]) => {
      if (activePanelId === undefined) return
      const nextActivePanelId = activePanelIdAfterReconcile(
        activePanelId,
        layoutSessionBlock.id,
        currentRows,
        finalRows,
      )
      if (nextActivePanelId !== activePanelId) {
        await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, nextActivePanelId)
      }
    }

    const currentSlots = currentRows
      .filter(row => row.id !== layoutSessionBlock.id && !isPanelStackRow(row))
      .map(row => ({row, blockId: panelBlockId(row)}))
    const currentStackRows = new Map(currentRows
      .filter(row => row.id !== layoutSessionBlock.id && isPanelStackRow(row))
      .map(row => [row.id, row]))

    const {rowsByTargetIndex, rowsToDelete} = planReconciliation(currentSlots, targetBlockIds)

    /** The current stack a target stack keeps, given the target leaves it
     *  holds: the first one's whose reused panel row is in a stack no earlier
     *  target took. A stack's row carries the column's UiState (its width),
     *  which belongs with its panels rather than with the URL; a target
     *  stack none of whose panels was stacked gets a new row. */
    const reusableStackRow = (firstLeafIndex: number, leafCount: number): BlockData | undefined => {
      for (let index = firstLeafIndex; index < firstLeafIndex + leafCount; index++) {
        const parentId = rowsByTargetIndex.get(index)?.row.parentId
        const stack = parentId ? currentStackRows.get(parentId) : undefined
        if (stack) return stack
      }
      return undefined
    }

    // Removed layout rows are deleted WITH their whole subtree
    // (`deleteLayoutRowSubtreeInTx`), same as `deletePanelRow`. Hierarchical
    // editing: anything meant to survive a reconcile is moved out of the doomed
    // subtree FIRST — the reused panels and kept stacks are relocated to their
    // targets by `materializeSlots` (`tx.move`), and unmatched panels are leaves
    // with nothing to preserve. So by delete time each doomed row's subtree
    // holds only what should go: its hidden property-field machinery (a flipped
    // workspace's materialized UiState props) and husk stacks that are deleted
    // again below if no target stack keeps them (idempotent). A bare `tx.delete`
    // would instead strand that machinery live under the tombstone (#8).
    for (const slot of rowsToDelete) {
      await deleteLayoutRowSubtreeInTx(tx, slot.row.id)
      deletedPanelRowIds.push(slot.row.id)
    }

    let targetLeafIndex = 0
    // Inbound `;active`: the first leaf carrying the flag wins (URL order).
    let urlActiveRowId: string | undefined
    /** The keys this level's rows already have, where every slot reuses a row
     *  and they are in order: minted keys differ every time, and would move and
     *  upload rows whose place did not change. */
    const orderKeysForSlots = (slots: readonly LayoutSlot[]): readonly string[] => {
      let leafIndex = targetLeafIndex
      const kept: string[] = []
      for (const slot of slots) {
        const leafCount = slot.kind === 'stack' ? collectLeafSlots(slot.children).length : 1
        const row = slot.kind === 'stack'
          ? reusableStackRow(leafIndex, leafCount)
          : rowsByTargetIndex.get(leafIndex)?.row
        leafIndex += leafCount
        const previous = kept.at(-1)
        if (!row || (previous !== undefined && row.orderKey <= previous)) {
          return keysBetween(null, null, slots.length)
        }
        kept.push(row.orderKey)
      }
      return kept
    }

    const materializeSlots = async (slots: readonly LayoutSlot[], parentId: string): Promise<void> => {
      const orderKeys = orderKeysForSlots(slots)
      for (let index = 0; index < slots.length; index++) {
        const target = slots[index]
        const orderKey = orderKeys[index]
        if (target.kind === 'stack') {
          const kept = reusableStackRow(targetLeafIndex, collectLeafSlots(target.children).length)
          if (kept) {
            currentStackRows.delete(kept.id)
            if (kept.orderKey !== orderKey || kept.parentId !== parentId) {
              await tx.move(kept.id, {parentId, orderKey})
            }
          }
          const stackId = kept?.id ?? await createPanelStackRowInTx(repo, tx, {
            workspaceId: parent.workspaceId,
            parentId,
            orderKey,
          })
          await materializeSlots(target.children, stackId)
          continue
        }
        if (target.kind === 'sublayout') {
          // Unreachable internal assertion: applyCurrentLayoutUrl degrades
          // URL-borne sublayouts before reconciling, and layoutSlotsFromRows
          // never produces them. Reaching here means a caller handed
          // reconcilePanelRows a sublayout directly — a bug, not user input.
          throw new Error('reconcilePanelRows: sublayout slots are not materializable yet')
        }

        const blockId = target.blockId
        const slot = rowsByTargetIndex.get(targetLeafIndex)
        targetLeafIndex++
        if (!slot) {
          const createdId = await createPanelRowInTx(repo, tx, {
            workspaceId: parent.workspaceId,
            parentId,
            orderKey,
            blockId,
            viewMode: target.viewMode,
            maximized: target.maximized,
          })
          const created = await tx.get(createdId)
          if (!created) throw new Error('Created panel row missing')
          await applyPanelUrlFlags(tx, created, target.rest, flags)
          if (target.active && urlActiveRowId === undefined) urlActiveRowId = createdId
          continue
        }

        await applyPanelUrlFlags(tx, slot.row, target.rest, flags)
        if (target.active && urlActiveRowId === undefined) urlActiveRowId = slot.row.id
        if (slot.row.orderKey !== orderKey || slot.row.parentId !== parentId) {
          await tx.move(slot.row.id, {parentId, orderKey})
        }
        if (slot.blockId !== blockId) {
          // Peek for the in-tx row write; stage the real store mutation.
          // The snapshot of the pane being left is taken NOW (tx time) —
          // commit-time state would snapshot a pane that already moved on.
          const restored = slot.blockId ? panelHistory.peekUrlNavigation(slot.row.id, blockId) : null
          const stagedAt = panelHistory.stageUrlNavigation(slot.row.id)
          const currentEntry = slot.blockId
            ? {blockId: slot.blockId, state: panelHistory.snapshot(slot.row.id)}
            : null
          stagedHistoryEffects.push(() =>
            panelHistory.commitUrlNavigation(slot.row.id, currentEntry, blockId, stagedAt))
          // The URL's slot context is authoritative for the mode here — the
          // restored VisitState's remembered viewMode is deliberately NOT
          // applied (that happens only on chevron back/forward).
          // Not awaited: with a single connection these reads wait for this transaction to end.
          readAheadInPanel(slot.row.id, blockId)
          await writePanelContent(tx, slot.row.id, blockId, restored?.state, {viewMode: target.viewMode})
        } else if (panelViewMode(slot.row) !== target.viewMode) {
          // Same content, different mode — sync the URL's mode onto the row.
          await tx.setProperty(slot.row.id, panelViewModeProp, target.viewMode)
        }
        // Synced independently of the content swap above: `writePanelContent`
        // leaves the flag alone because in-pane navigation keeps maximize (see
        // `panelMaximizedProp` for why reconcile does no repair here).
        if (isPanelRowMaximized(slot.row) !== (target.maximized === true)) {
          await tx.setProperty(slot.row.id, panelMaximizedProp, target.maximized === true)
        }
      }
    }

    await materializeSlots(targetSlots, layoutSessionBlock.id)

    for (const stackRow of currentStackRows.values()) {
      await deleteLayoutRowSubtreeInTx(tx, stackRow.id)
    }

    // Either/or: an inbound `;active` names a row THIS reconcile just
    // materialized (never a deleted one), so it fully supersedes the
    // repair remap; without it, repair handles a deleted active row.
    if (urlActiveRowId !== undefined) {
      if (urlActiveRowId !== activePanelId) {
        await tx.setProperty(layoutSessionBlock.id, activePanelIdProp, urlActiveRowId)
      }
    } else {
      await repairActivePanelId(await loadSubtreeRowsInTx(tx, parent))
    }
    if (isCancelled?.()) throw new ReconcileCancelled()
    return true
  }, {scope: ChangeScope.UiState, description: 'reconcile panel layout from URL'})

  flushPendingEditorContent()
  const changed = await runTx()

  // History effects only after the tx committed: ANY in-tx throw
  // (materialization, stack cleanup, active-panel repair, a cancellation
  // abort) rolls the row writes back, and the untouched non-transactional
  // history simply survives with them. Swap commits and the deletes'
  // clears touch disjoint rows (planReconciliation), so their relative
  // order is unobservable.
  // (These are plain Map operations and cannot throw in production; a
  // throw here would strand the remaining effects, which only probe tests
  // provoke.)
  for (const effect of stagedHistoryEffects) {
    effect()
  }
  for (const id of deletedPanelRowIds) {
    panelHistory.clear(id)
  }
  return {changed}
}

export const retargetPanelBlockIds = async (
  repo: Repo,
  layoutSessionBlock: Block,
  fromId: string,
  toId: string,
): Promise<void> => {
  if (fromId === toId) return

  // Same staged-history discipline as reconcilePanelRows: peek in-tx,
  // mutate the non-transactional store only after commit.
  const stagedHistoryEffects: (() => void)[] = []
  await repo.tx(async tx => {
    const parent = await tx.get(layoutSessionBlock.id)
    if (!parent) {
      throw new Error(`retargetPanelBlockIds: layout session block ${layoutSessionBlock.id} not found`)
    }

    const currentRows = await loadSubtreeRowsInTx(tx, parent)
    const panelRows = currentRows
      .filter(row => row.id !== layoutSessionBlock.id && !isPanelStackRow(row))
      .filter(row => panelBlockId(row) === fromId)

    for (const row of panelRows) {
      const restored = panelHistory.peekUrlNavigation(row.id, toId)
      const stagedAt = panelHistory.stageUrlNavigation(row.id)
      const currentEntry = {blockId: fromId, state: panelHistory.snapshot(row.id)}
      stagedHistoryEffects.push(() =>
        panelHistory.commitUrlNavigation(row.id, currentEntry, toId, stagedAt))
      // No viewMode option: a merge retarget clears the mode (it belonged
      // to the (pane, source-block) pair, and the source block is gone).
      await writePanelContent(tx, row.id, toId, restored?.state)
    }
  }, {scope: ChangeScope.UiState, description: 'retarget merged panels'})
  for (const effect of stagedHistoryEffects) {
    effect()
  }
}

/**
 * Is `sessionBlockId` the addressee of a same-workspace route carrying
 * `wsContext`? ONE authority for both URL directions — inbound application
 * (applyCurrentLayoutUrl defers non-addressees) and outbound projection
 * (handleRowsChanged refuses to write this session's rows under another
 * addressee's hash). Core keeps ws-context opaque, so the addressee of a
 * CLAIMED context (see claimLayoutContextKey) comes from the consumer's
 * registered LayoutSessionRouter; everything else falls out of two facts
 * core does own: context-free routes address the per-device BASE session,
 * and the base session is never a claimed context's addressee.
 *
 *   claimed context + router      → addressee = resolveSessionKey(route);
 *                                   null OR '' fold to base. A THROWING
 *                                   router (third-party code on core's
 *                                   boot path) is logged and treated as
 *                                   "not the addressee" — the safe default
 *                                   for a claimed context is defer.
 *   claimed context + NO router   → addressee unknowable (consumer not
 *                                   loaded yet — the boot race): nobody.
 *   unclaimed/no context + router → base-addressed; NON-base sessions are
 *                                   not it (the router's presence is the
 *                                   multi-session-mode signal — this keeps
 *                                   a pasted context-free link from
 *                                   collapsing a lane's rows).
 *   unclaimed/no context, no router → single-session behavior: everyone
 *                                   is the addressee (fresh workspaces
 *                                   still reach the empty-landing path;
 *                                   `#ws;foo=bar/a` with no claimant
 *                                   applies like any deep link).
 *
 * Entry grammar is `key[=value]` (canonicalized by parseLayout), so the
 * key is everything before the first '='.
 */
const isRouteAddressee = (
  repo: Repo,
  workspaceId: string,
  wsContext: readonly string[] | undefined,
  sessionBlockId: string,
): boolean => {
  const baseBlockId = layoutSessionBlockIdForKey(workspaceId, repo.user.id, repo.client.baseLayoutSessionId)
  const claimedContext = wsContext?.some(entry =>
    repo.client.hasClaimedLayoutContextKey(workspaceId, entry.split('=')[0])) ?? false
  const router = repo.client.layoutSessionRouter
  if (!claimedContext) return router ? sessionBlockId === baseBlockId : true
  if (!router) return false
  let sessionKey: string | null
  try {
    sessionKey = router.resolveSessionKey({workspaceId, wsContext: wsContext!})
  } catch (error) {
    console.error('LayoutSessionRouter.resolveSessionKey threw — treating the route as not addressed here', error)
    return false
  }
  const addressee = sessionKey ? layoutSessionBlockIdForKey(workspaceId, repo.user.id, sessionKey) : baseBlockId
  return addressee === sessionBlockId
}

export interface ApplyCurrentLayoutUrlArgs {
  repo: Repo
  workspaceId: string
  layoutSessionBlock: Block
  hash?: string
  replaceHash?: (hash: string) => void
  /** Caller liveness for an apply whose owner can die mid-flight (the
   *  projection is disposed on a session switch). Guarantees after a
   *  cancellation is observed: the URL is never written, and row writes
   *  either roll back (cancellation observed inside the reconcile tx, which
   *  aborts it) or stand as committed (cancellation landing after the tx
   *  committed, during the final canonicalization load) — committed writes
   *  targeted this apply's own session with the hash it started from, so
   *  they are consistent saved state either way. */
  isCancelled?: () => boolean
}

export const applyCurrentLayoutUrl = async ({
  repo,
  workspaceId,
  layoutSessionBlock,
  hash = typeof window === 'undefined' ? '' : window.location.hash,
  replaceHash,
  isCancelled,
}: ApplyCurrentLayoutUrlArgs): Promise<ApplyLayoutResult> => {
  const flags = panelUrlFlags(repo)
  const route = parseLayout(hash)
  if (route.workspaceId && route.workspaceId !== workspaceId) {
    return {kind: 'ignored'}
  }
  // Route addressing (the session-router seam): a session applies a route
  // only when it is the addressee — 'deferred' touches neither rows nor
  // URL. See isRouteAddressee for the rule.
  if (!isRouteAddressee(repo, workspaceId, route.wsContext, layoutSessionBlock.id)) {
    return {kind: 'deferred'}
  }
  // Degrade sublayout columns BEFORE they can reach row materialization
  // (which would throw); the canonicalization below rewrites the URL.
  const targetSlots = hasSublayoutSlots(route.slots)
    ? degradeSublayoutSlots(route.slots)
    : route.slots

  const currentRows = await layoutSessionRows(layoutSessionBlock).load()
  if (isCancelled?.()) return {kind: 'cancelled'}
  const currentSlots = layoutSlotsFromRows(layoutSessionBlock.id, currentRows, flags)

  if (targetSlots.length === 0) {
    if (currentSlots.length > 0) {
      // Ws-context (e.g. `;persp=`) has no row representation — like slot
      // `rest`, it lives in the URL only, so every rebuilt hash re-attaches
      // the incoming route's entries or a normalization would eat them.
      replaceHash?.(preserveHashQueryParams(
        buildLayoutFromSlots(workspaceId, currentSlots, route.wsContext), hash))
      return {kind: 'normalized'}
    }
    return {kind: 'empty'}
  }

  let changed: boolean
  try {
    ({changed} = await reconcilePanelRows(repo, layoutSessionBlock, targetSlots, isCancelled, currentRows))
  } catch (error) {
    // Cancellation observed INSIDE the tx aborted it — rows rolled back,
    // nothing to canonicalize, and the URL belongs to whoever cancelled us.
    if (error instanceof ReconcileCancelled) return {kind: 'cancelled'}
    throw error
  }

  // Canonicalize the URL against what the rows actually hold (adds `;active`,
  // canonical entry order, un-parenthesizes degraded sublayouts) in ONE
  // replace. `rest` entries and the ws-context the hash carried are
  // re-attached (rows can't store either). Cannot loop: replaceState fires
  // no event, and a second pass over the replaced hash compares equal.
  const finalRows = changed
    ? await layoutSessionRows(layoutSessionBlock).load()
    : currentRows
  // Cancelled after the tx committed (during the final load): the committed
  // rows stand — they targeted our own session with the hash this apply
  // started from (see the isCancelled arg doc) — but the URL is off-limits.
  if (isCancelled?.()) return {kind: 'cancelled'}
  const finalSlots = layoutSlotsFromRows(layoutSessionBlock.id, finalRows, flags)
  const canonical = buildLayoutFromSlots(workspaceId, withRestFromUrl(route.slots, finalSlots, flags), route.wsContext)
  if (canonical !== `#${splitHashRouteAndParams(hash).route}`) {
    replaceHash?.(preserveHashQueryParams(canonical, hash))
    return {kind: 'normalized'}
  }
  return {kind: changed ? 'applied' : 'noop'}
}

export interface PanelLayoutProjectionOptions {
  repo: Repo
  workspaceId: string
  layoutSessionBlock: Block
  getHash?: () => string
  pushHash?: (hash: string) => void
  replaceHash?: (hash: string) => void
  subscribeToUrl?: (listener: () => void) => Unsubscribe
}

const defaultGetHash = (): string => window.location.hash
const defaultPushHash = (hash: string): void => {
  window.history.pushState(null, '', preserveHashQueryParams(hash, window.location.hash))
}
const defaultReplaceHash = (hash: string): void => {
  window.history.replaceState(null, '', preserveHashQueryParams(hash, window.location.hash))
}
const defaultSubscribeToUrl = (listener: () => void): Unsubscribe => {
  window.addEventListener('hashchange', listener)
  window.addEventListener('popstate', listener)
  return () => {
    window.removeEventListener('hashchange', listener)
    window.removeEventListener('popstate', listener)
  }
}

export class PanelLayoutProjection {
  private readonly repo: Repo
  private readonly workspaceId: string
  private readonly layoutSessionBlock: Block
  private readonly getHash: () => string
  private readonly pushHash: (hash: string) => void
  private readonly replaceHash: (hash: string) => void
  private readonly subscribeToUrl: (listener: () => void) => Unsubscribe
  private readonly listeners = new CallbackSet<[]>('PanelLayoutProjection')
  private unsubscribeRows: Unsubscribe | null = null
  private unsubscribeUrl: Unsubscribe | null = null
  private inboundQueue: Promise<void> = Promise.resolve()
  private lastSlots: readonly LayoutSlot[] = []
  private pendingInbound = 0
  private outboundSuppressed = false
  private outboundGeneration = 0
  /** Terminal: set by dispose(), never cleared (projections are one-shot
   *  per effect — nothing restarts a disposed one). Guards the QUEUED work
   *  `applyCurrentUrl` schedules AND (via the apply's isCancelled hook) the
   *  in-flight apply itself: with the hook applying post-start (see
   *  usePanelLayoutProjection) a rapid session switch could otherwise have a
   *  dead session's late apply rewrite the hash from ITS rows after the next
   *  session took over — whether the dispose landed while the work was still
   *  queued or mid-await inside applyCurrentLayoutUrl. */
  private disposed = false

  constructor(options: PanelLayoutProjectionOptions) {
    this.repo = options.repo
    this.workspaceId = options.workspaceId
    this.layoutSessionBlock = options.layoutSessionBlock
    this.getHash = options.getHash ?? defaultGetHash
    this.pushHash = options.pushHash ?? defaultPushHash
    this.replaceHash = options.replaceHash ?? defaultReplaceHash
    this.subscribeToUrl = options.subscribeToUrl ?? defaultSubscribeToUrl
  }

  async start(): Promise<void> {
    if (this.unsubscribeRows || this.unsubscribeUrl) return
    const rowsHandle = layoutSessionRows(this.layoutSessionBlock)
    const initialRows = await rowsHandle.load()
    this.lastSlots = layoutSlotsFromRows(this.layoutSessionBlock.id, initialRows, panelUrlFlags(this.repo))
    this.unsubscribeRows = rowsHandle.subscribe(rows => {
      this.handleRowsChanged(rows)
    })
    this.unsubscribeUrl = this.subscribeToUrl(() => {
      // Never let an inbound-URL failure escape as an unhandled rejection —
      // the queue itself already swallows prior failures, but the returned
      // promise from THIS application can still reject.
      this.applyCurrentUrl().catch(error => {
        console.error('PanelLayoutProjection: applying URL change failed', error)
      })
    })
  }

  /** ORDERING CONTRACT for session-switching hosts: dispose() must
   *  happen-before the successor session's hash is installed. The
   *  cancellation guards all key off `disposed` — a host that installs the
   *  new hash FIRST leaves this projection live to receive it (via
   *  hashchange or a queued apply). With a router registered the
   *  addressing seam (isRouteAddressee) now catches that mis-delivery in
   *  BOTH directions — the inbound apply defers, the outbound write
   *  skips — so the contract is defense-in-depth rather than the only
   *  line; it remains load-bearing for context-free hashes when no
   *  router is up. */
  dispose(): void {
    this.disposed = true
    this.unsubscribeRows?.()
    this.unsubscribeRows = null
    this.unsubscribeUrl?.()
    this.unsubscribeUrl = null
    this.listeners.clear()
  }

  subscribe(listener: () => void): Unsubscribe {
    return this.listeners.add(listener)
  }

  applyCurrentUrl(): Promise<void> {
    this.pendingInbound++
    this.inboundQueue = this.inboundQueue
      .catch(() => {})
      .then(async () => {
        try {
          // Queued after dispose (or disposed while waiting in the queue):
          // don't touch rows or the hash on behalf of a dead projection.
          // (isCancelled extends this guard mid-flight — see `disposed`.)
          if (this.disposed) return
          const result = await applyCurrentLayoutUrl({
            repo: this.repo,
            workspaceId: this.workspaceId,
            layoutSessionBlock: this.layoutSessionBlock,
            hash: this.getHash(),
            isCancelled: () => this.disposed,
            replaceHash: hash => {
              this.replaceHash(hash)
              this.listeners.notify()
            },
          })
          if (result.kind === 'applied' || result.kind === 'normalized' || result.kind === 'ignored') {
            this.listeners.notify()
          }
        } finally {
          this.pendingInbound--
          if (this.pendingInbound === 0 && this.outboundSuppressed && !this.disposed) {
            // One deferred outbound pass with FRESH rows: a rows state that
            // legitimately diverged while inbound was in flight still
            // projects; an echo of the inbound's own writes compares equal
            // and stays silent. The suppressed flag is cleared only after a
            // successful load (a throw keeps the divergence pending), and
            // the generation check skips the pass when a live subscription
            // event was processed after drain (its rows are newer).
            const generationAtDrain = this.outboundGeneration
            const rows = await layoutSessionRows(this.layoutSessionBlock).load()
            // Re-check after the await: a NEW inbound may have queued during
            // the load (and rows events suppressed under it re-set the flag),
            // or the projection may have been disposed mid-load. Bail WITHOUT
            // clearing — a new inbound's own drain owns the flag now
            // (clearing here would strand its suppressed divergence), and a
            // disposed projection must not write the hash at all.
            if (this.pendingInbound === 0 && !this.disposed) {
              this.outboundSuppressed = false
              if (this.outboundGeneration === generationAtDrain) {
                this.handleRowsChanged(rows)
              }
            }
          }
        }
      })
    return this.inboundQueue
  }

  /**
   * Is the hash entry we're LEAVING unreturnable — i.e. does a pane we're
   * navigating away from render a block known to be deleted?
   *
   * Scoped to the blocks actually being left (`current` minus `next`), not
   * every leaf in the layout. Scanning the whole layout meant one pane stuck on
   * a tombstone downgraded *every* navigation in *every* pane to a replace for
   * the rest of the session, silently killing browser Back.
   *
   * "Known deleted" is a tombstone in cache, or an id recovery has positively
   * confirmed dead — NOT merely a confirmed-missing cache marker. `repo.load`
   * markMissing's any row it can't find, including one that simply hasn't
   * replicated yet, and `PanelContentRecovery` calls `load()` on exactly those.
   * Inferring death from that marker would replace the hash entry for a valid
   * deep link, so Back could never return to it once the row arrived.
   */
  private leavingDeletedBlock(
    current: readonly LayoutSlot[],
    next: readonly LayoutSlot[],
  ): boolean {
    // Compared by OCCURRENCE COUNT, not as a set of ids and not positionally.
    //
    // A set difference is too weak: with the same page open in two panes and
    // only one recovering, the id is still present in `next`, so it concludes
    // nothing was left and pushes a history entry in which a pane still renders
    // a dead block.
    //
    // A positional (index-by-index) compare is too strong: closing a pane
    // shifts every later leaf down an index, so a pane that kept its block
    // reads as "left". With another pane stranded on a tombstone, closing an
    // unrelated pane then replaced instead of pushed, and Back skipped the
    // whole layout.
    //
    // Counts get both right: a block is being left iff strictly fewer panes
    // render it after the navigation than before.
    const nextCounts = countLeavesByBlockId(next)
    for (const [blockId, count] of countLeavesByBlockId(current)) {
      if (count <= (nextCounts.get(blockId) ?? 0)) continue
      if (this.repo.block(blockId).peekRaw()?.deleted === true
        || isBlockConfirmedDeleted(blockId)) return true
    }
    return false
  }

  private handleRowsChanged(rows: readonly BlockData[]): void {
    // Dead projections don't write the hash — the rows subscription is
    // unsubscribed by dispose(), but the handle store snapshots its listener
    // list before dispatching, so a co-subscriber earlier in the SAME
    // dispatch can dispose this projection and our already-snapshotted
    // callback still runs.
    if (this.disposed) return
    // While an inbound apply is in flight, a rows event necessarily compares
    // OLD rows against the NEW hash — writing that back would clobber the
    // just-navigated hash (Back silently undone) and the queued reconcile
    // would then apply the clobbered URL. Defer to one pass after the queue
    // drains (see applyCurrentUrl); lastSlots stays put so that pass still
    // sees the divergence.
    if (this.pendingInbound > 0) {
      this.outboundSuppressed = true
      return
    }
    this.outboundGeneration++

    const flags = panelUrlFlags(this.repo)
    const slots = layoutSlotsFromRows(this.layoutSessionBlock.id, rows, flags)
    if (sameLayoutSlots(this.lastSlots, slots, 'exact', flags)) return
    this.lastSlots = slots

    // Echo guard by ROUTE EQUIVALENCE, not raw string compare: the current
    // hash may carry `?query` params or unknown slot-context entries that
    // rows can't represent — a raw compare would push over them, erasing
    // them and double-pushing history entries. (viewMode and active DO
    // round-trip through rows now, so they participate in the comparison;
    // only registered flags from `rest` participate.)
    const current = parseLayout(this.getHash())
    const sameWorkspace = current.workspaceId === this.workspaceId
    // Outbound mirror of the inbound addressing rule (isRouteAddressee):
    // if the CURRENT hash is addressed to some other session — e.g. a
    // popstate-installed lane entry reaching a still-live base projection
    // in the window before the host reacts — writing our rows over it
    // would smuggle THIS session's layout under the other addressee's
    // attribution. Skip the write entirely. The swallowed divergence is
    // NOT retried outbound: on re-activation the inbound apply makes the
    // URL win (rows changed during the foreign-hash window revert), which
    // is session-switch semantics — the alternative was a mis-attributed
    // push.
    if (sameWorkspace
      && !isRouteAddressee(this.repo, this.workspaceId, current.wsContext, this.layoutSessionBlock.id)) return
    if (sameWorkspace && sameLayoutSlots(current.slots, slots, 'exact', flags)) return

    // Same carry rule as slot `rest`: the current hash's ws-context (e.g.
    // `;persp=`) has no row representation, so every outbound hash rebuilt
    // from rows must re-attach it — dropping it on a row change would strip
    // the perspective lane off every history entry the projection writes
    // (breaking Back's lane attribution). Skipped on a workspace mismatch:
    // the context belongs to the other workspace's token.
    const outboundSlots = sameWorkspace ? withRestFromUrl(current.slots, slots, flags) : slots
    const nextHash = buildLayoutFromSlots(
      this.workspaceId, outboundSlots, sameWorkspace ? current.wsContext : undefined)
    if (sameWorkspace && sameLayoutSlots(current.slots, slots, 'ignore-active', flags)) {
      // Active-only diff: which pane is focused is not a history entry —
      // rewrite the current one instead of pushing.
      this.replaceHash(nextHash)
    } else if (sameWorkspace && this.leavingDeletedBlock(current.slots, slots)) {
      // The entry we'd be leaving renders a DELETED block, so it is not
      // somewhere the user can meaningfully return to. Pushing would trap
      // them: browser Back lands on the dead page, `PanelContentRecovery`
      // retargets the pane and pushes the replacement again, and the dead
      // entry can never be stepped past. Rewrite it instead.
      this.replaceHash(nextHash)
    } else {
      this.pushHash(nextHash)
    }
    this.listeners.notify()
  }
}
