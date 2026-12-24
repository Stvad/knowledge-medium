/**
 * Kernel tree mutators. Each is registered as a `Mutator` via
 * `defineMutator` and dispatched from `repo.mutate.X(args)` or
 * `repo.run('name', args)`, running inside a `repo.tx` that the
 * dispatch wrapper opens automatically with the mutator's scope.
 */

import { z } from 'zod'
import {
  ChangeScope,
  CORE_BLOCK_SPLIT_EVENT,
  defineMutator,
  type AnyMutator,
  type BlockData,
  type BlockReference,
  type PropertySchema,
  type Tx,
} from '@/data/api'
import { BlockNotFoundError } from '@/data/api'
import {
  keyAtEnd,
  keyBetween,
  keysBetween,
  unlistedIndexAmong,
} from './orderKey'
import {
  keyImmediatelyAfter,
  keyImmediatelyBefore,
  keysImmediatelyAfter,
  keysImmediatelyBefore,
} from './orderKeyPlacement'
import { isCollapsedProp } from '@/data/properties'
import { visibleChildrenOf } from '@/data/visibleChildren'
import {
  displayScopeOf,
  propertyDisplayScopeSchema,
  type PropertyDisplayScopeLevels,
} from '@/data/propertyDisplayMode'
import {
  mergeBlocksInTx,
  type ContentStrategy,
} from './blockMerge'
import { deleteSubtreeAnnouncedInTx } from './subtreeDelete'

// ──── Common helpers ────

/** Read a block; throws BlockNotFoundError. Used by mutators that need
 *  more than the bare id (workspace lookup, sibling lookup, etc). */
const requireBlock = async (tx: Tx, id: string) => {
  const data = await tx.get(id)
  if (data === null) throw new BlockNotFoundError(id)
  return data
}

// `createSiblingAbove` / `createSiblingBelow` funnel through `orderKeyForInsert`
// (rather than computing against `tx.adjacentSibling`) so the tie-safe
// placement lives in exactly one place. The adjacent-sibling query resolves a
// tied neighbour by the `(order_key, id)` tiebreak — i.e. it returns a row with
// the SAME order_key — which would feed `keyBetween(equal, equal)` and throw
// (A1). `orderKeyForInsert` instead places the new sibling exactly adjacent,
// breaking the tie by re-keying the run when one blocks the slot.
const orderKeyAfterSibling = (tx: Tx, sibling: BlockData): Promise<string> =>
  orderKeyForInsert(tx, sibling.parentId, sibling.workspaceId, {
    kind: 'after',
    siblingId: sibling.id,
  })

const orderKeyBeforeSibling = (tx: Tx, sibling: BlockData): Promise<string> =>
  orderKeyForInsert(tx, sibling.parentId, sibling.workspaceId, {
    kind: 'before',
    siblingId: sibling.id,
  })

/** Placement of a block within a parent's child list — an explicit
 *  position used by the insert/move mutators. */
export type InsertPosition =
  | { kind: 'first' }
  | { kind: 'last' }
  | { kind: 'after'; siblingId: string }
  | { kind: 'before'; siblingId: string }

/** Compute the order_key for placing a block under `parentId` at a given
 *  `position`. Reads sibling list from SQL (tx.childrenOf is sorted by
 *  (order_key, id) per §11.4). `parentId === null` enumerates
 *  workspace-root siblings; the caller passes `workspaceId` explicitly
 *  so the lookup is scoped correctly even before the tx has pinned a
 *  workspace via a write (kernel mutators read the sibling/parent row
 *  first and have the workspace in hand at that point).
 *
 *  `{before,after}` place the block EXACTLY adjacent to the anchor (between it
 *  and its neighbour on that side), breaking a tie by re-keying the run when one
 *  blocks the slot — so this MAY write to sibling rows (see `orderKeyPlacement`).
 *  Pass `moving` when relocating EXISTING blocks (so they aren't treated as
 *  siblings of themselves / re-keyed by the move).
 *
 *  Exported for deterministic-id creators (`getOrCreateTypedChild`), which
 *  insert through `tx.createOrGet` rather than this file's `createChild`
 *  mutator — they need `systemMint`, which `createChild` has no way to pass
 *  — but must still place the row the way every other create does. */
export const orderKeyForInsert = async (
  tx: Tx,
  parentId: string | null,
  workspaceId: string,
  position: InsertPosition,
  moving?: readonly string[],
): Promise<string> => (await orderKeysForInsert(tx, parentId, workspaceId, position, 1, moving))[0]

/** {@link orderKeyForInsert} for a contiguous run of `n` siblings, in
 *  ascending order — one sibling read for the whole run. An anchor that is
 *  itself `moving` stands for the place it leaves. */
export const orderKeysForInsert = async (
  tx: Tx,
  parentId: string | null,
  workspaceId: string,
  position: InsertPosition,
  n: number,
  moving: readonly string[] = [],
): Promise<string[]> => {
  const all = await tx.childrenOf(parentId, workspaceId)
  const leaving = new Set(moving)
  const siblings = all.filter(s => !leaving.has(s.id))
  const atStart = () => keysBetween(null, siblings[0]?.orderKey ?? null, n)

  if (position.kind === 'first') return atStart()
  if (position.kind === 'last') {
    return keysBetween(siblings.at(-1)?.orderKey ?? null, null, n)
  }
  // after / before — locate the anchor sibling and place exactly adjacent.
  const anchorIx = all.findIndex(s => s.id === position.siblingId)
  if (anchorIx < 0) {
    throw new Error(
      `position.${position.kind === 'after' ? 'after' : 'before'} sibling ${position.siblingId} not found under ${parentId ?? 'root'}`,
    )
  }
  const ix = all.slice(0, anchorIx).filter(s => !leaving.has(s.id)).length
  if (leaving.has(position.siblingId)) {
    return ix === 0 ? atStart() : keysImmediatelyAfter(tx, parentId, siblings, ix - 1, n)
  }
  return position.kind === 'after'
    ? keysImmediatelyAfter(tx, parentId, siblings, ix, n)
    : keysImmediatelyBefore(tx, parentId, siblings, ix, n)
}

const positionSchema = z.discriminatedUnion('kind', [
  z.object({kind: z.literal('first')}),
  z.object({kind: z.literal('last')}),
  z.object({kind: z.literal('after'), siblingId: z.string()}),
  z.object({kind: z.literal('before'), siblingId: z.string()}),
])

/** Re-home `block` under `parentId` at `position`, computing the order
 *  key. The shared core of `core.move` (explicit placement) and
 *  `moveVertical`'s cross-parent edge case — both funnel their final write
 *  through here. `block.id` is excluded from the sibling list so a same-parent
 *  move places the block relative to the OTHER siblings (and the tie-break
 *  re-key never moves the block out from under itself). */
const relocateBlock = async (
  tx: Tx,
  block: BlockData,
  parentId: string | null,
  position: InsertPosition,
): Promise<void> => {
  const orderKey = await orderKeyForInsert(tx, parentId, block.workspaceId, position, [block.id])
  await tx.move(block.id, {parentId, orderKey})
}

/** Reveal a block's children by clearing a collapsed flag. Structural
 *  placements that put a block *as a child of* `id` call this so the
 *  inserted/moved block can't land inside a closed subtree and vanish.
 *  The shared invariant behind indent (reparent under previous sibling),
 *  moveVertical (descend into a neighbour), child-first create-below
 *  (vim `o` / Enter on a collapsed scope root), and paste-as-child.
 *  No-op when not collapsed. */
export const revealChildren = async (tx: Tx, id: string): Promise<void> => {
  if (await tx.getProperty(id, isCollapsedProp)) {
    await tx.setProperty(id, isCollapsedProp, false)
  }
}

// ──── setContent ────

export const setContent = defineMutator<{id: string; content: string}, void>({
  name: 'core.setContent',
  argsSchema: z.object({id: z.string(), content: z.string()}),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `set content on ${id}`,
  apply: async (tx, {id, content}) => {
    await tx.update(id, {content})
  },
})

// ──── setProperty (typed; codec applied by tx.setProperty) ────

/** Args for the kernel setProperty mutator. The `schema` field is a
 *  PropertySchema reference — TypeScript provides safety at call sites;
 *  runtime validation is permissive because PropertySchema instances
 *  carry codec functions and aren't structurally validatable. Dynamic
 *  plugins typically wrap this with their own typed mutator (per §12.1
 *  example). */
const setPropertySchema = z.object({
  id: z.string(),
  schema: z.unknown(),
  value: z.unknown(),
})

export const setProperty = defineMutator<
  {id: string; schema: PropertySchema<unknown>; value: unknown},
  void
>({
  name: 'core.setProperty',
  argsSchema: setPropertySchema as unknown as { parse: (x: unknown) => {id: string; schema: PropertySchema<unknown>; value: unknown} },
  // Scope is derived from the property's own `changeScope` so UI-state
  // schemas land in the UiState undo bucket, UserPrefs schemas in their
  // own, and content schemas keep the BlockDefault behavior. All scopes
  // upload uniformly; the scope identity is about undo segregation and
  // schema validation, not upload routing. Without this, every property
  // write would be tagged as a content edit regardless of how it was
  // declared.
  scope: ({schema}) => schema.changeScope,
  describe: ({id, schema}) => `set property ${schema.name} on ${id}`,
  apply: async (tx, {id, schema, value}) => {
    await tx.setProperty(id, schema, value)
  },
})

// ──── delete (subtree-aware soft-delete) ────

export const deleteBlock = defineMutator<{id: string}, void>({
  name: 'core.delete',
  argsSchema: z.object({id: z.string()}),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `delete ${id} (subtree)`,
  apply: async (tx, {id}) => {
    await deleteSubtreeAnnouncedInTx(tx, id)
  },
})

// ──── restore (single block) ────

export const restoreBlock = defineMutator<{id: string}, void>({
  name: 'core.restore',
  argsSchema: z.object({id: z.string()}),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `restore ${id}`,
  apply: async (tx, {id}) => {
    await tx.restore(id)
  },
})

// ──── createChild ────

interface CreateChildArgs {
  parentId: string
  content?: string
  properties?: Record<string, unknown>
  references?: BlockReference[]
  /** Where to insert under the parent. Default 'last'. */
  position?:
    | { kind: 'first' }
    | { kind: 'last' }
    | { kind: 'after'; siblingId: string }
    | { kind: 'before'; siblingId: string }
  /** Optional explicit id (deterministic-id callers). Engine assigns
   *  a UUID when absent. */
  id?: string
  /** Reveal the parent if it's collapsed, so the new child is visible.
   *  User-initiated "create child and focus it" paths (vim `o`, Enter
   *  on a collapsed scope root) set this; programmatic child creation
   *  leaves it off to avoid force-expanding. */
  revealParent?: boolean
}

const createChildSchema = z.object({
  parentId: z.string(),
  content: z.string().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  references: z.array(z.object({id: z.string(), alias: z.string()})).optional(),
  position: positionSchema.optional(),
  id: z.string().optional(),
  revealParent: z.boolean().optional(),
})

export const createChild = defineMutator<CreateChildArgs, string>({
  name: 'core.createChild',
  argsSchema: createChildSchema,
  resultSchema: z.string(),
  scope: ChangeScope.BlockDefault,
  describe: ({parentId}) => `create child under ${parentId}`,
  apply: async (tx, args) => {
    const parent = await requireBlock(tx, args.parentId)
    const orderKey = await orderKeyForInsert(tx, args.parentId, parent.workspaceId, args.position ?? {kind: 'last'})
    if (args.revealParent) await revealChildren(tx, args.parentId)
    return tx.create({
      id: args.id,
      workspaceId: parent.workspaceId,
      parentId: args.parentId,
      orderKey,
      content: args.content ?? '',
      properties: args.properties,
      references: args.references,
    })
  },
})

// ──── createSiblingAbove / createSiblingBelow ────

const siblingArgsSchema = z.object({
  siblingId: z.string(),
  content: z.string().optional(),
  properties: z.record(z.string(), z.unknown()).optional(),
  references: z.array(z.object({id: z.string(), alias: z.string()})).optional(),
  id: z.string().optional(),
})

interface SiblingArgs {
  siblingId: string
  content?: string
  properties?: Record<string, unknown>
  references?: BlockReference[]
  id?: string
}

export const createSiblingAbove = defineMutator<SiblingArgs, string>({
  name: 'core.createSiblingAbove',
  argsSchema: siblingArgsSchema,
  resultSchema: z.string(),
  scope: ChangeScope.BlockDefault,
  describe: ({siblingId}) => `create sibling above ${siblingId}`,
  apply: async (tx, args) => {
    const sibling = await requireBlock(tx, args.siblingId)
    const orderKey = await orderKeyBeforeSibling(tx, sibling)
    return tx.create({
      id: args.id,
      workspaceId: sibling.workspaceId,
      parentId: sibling.parentId,
      orderKey,
      content: args.content ?? '',
      properties: args.properties,
      references: args.references,
    })
  },
})

export const createSiblingBelow = defineMutator<SiblingArgs, string>({
  name: 'core.createSiblingBelow',
  argsSchema: siblingArgsSchema,
  resultSchema: z.string(),
  scope: ChangeScope.BlockDefault,
  describe: ({siblingId}) => `create sibling below ${siblingId}`,
  apply: async (tx, args) => {
    const sibling = await requireBlock(tx, args.siblingId)
    const orderKey = await orderKeyAfterSibling(tx, sibling)
    return tx.create({
      id: args.id,
      workspaceId: sibling.workspaceId,
      parentId: sibling.parentId,
      orderKey,
      content: args.content ?? '',
      properties: args.properties,
      references: args.references,
    })
  },
})

// ──── insertChildren ────

interface InsertChildrenArgs {
  parentId: string
  items: Array<{
    id?: string
    content?: string
    properties?: Record<string, unknown>
    references?: BlockReference[]
  }>
  /** Where to insert the run under the parent. Default 'last'. */
  position?:
    | { kind: 'first' }
    | { kind: 'last' }
    | { kind: 'after'; siblingId: string }
    | { kind: 'before'; siblingId: string }
}

const insertChildrenSchema = z.object({
  parentId: z.string(),
  items: z.array(z.object({
    id: z.string().optional(),
    content: z.string().optional(),
    properties: z.record(z.string(), z.unknown()).optional(),
    references: z.array(z.object({id: z.string(), alias: z.string()})).optional(),
  })),
  position: positionSchema.optional(),
})

export const insertChildren = defineMutator<InsertChildrenArgs, string[]>({
  name: 'core.insertChildren',
  argsSchema: insertChildrenSchema,
  resultSchema: z.array(z.string()),
  scope: ChangeScope.BlockDefault,
  describe: ({parentId, items}) => `insert ${items.length} children under ${parentId}`,
  apply: async (tx, args) => {
    if (args.items.length === 0) return []
    const parent = await requireBlock(tx, args.parentId)
    const keys = await orderKeysForInsert(
      tx, args.parentId, parent.workspaceId, args.position ?? {kind: 'last'}, args.items.length,
    )
    const ids: string[] = []
    for (let i = 0; i < args.items.length; i++) {
      const item = args.items[i]
      const id = await tx.create({
        id: item.id,
        workspaceId: parent.workspaceId,
        parentId: args.parentId,
        orderKey: keys[i],
        content: item.content ?? '',
        properties: item.properties,
        references: item.references,
      })
      ids.push(id)
    }
    return ids
  },
})

// ──── move (explicit) ────

interface MoveArgs {
  id: string
  parentId: string | null
  position:
    | { kind: 'first' }
    | { kind: 'last' }
    | { kind: 'after'; siblingId: string }
    | { kind: 'before'; siblingId: string }
}

const moveSchema = z.object({
  id: z.string(),
  parentId: z.string().nullable(),
  position: positionSchema,
})

export const move = defineMutator<MoveArgs, void>({
  name: 'core.move',
  argsSchema: moveSchema,
  scope: ChangeScope.BlockDefault,
  describe: ({id, parentId}) => `move ${id} → ${parentId ?? 'root'}`,
  apply: async (tx, args) => {
    // Read the moving block first so we know which workspace's root
    // siblings to enumerate when args.parentId is null. The block's
    // workspace_id is immutable (server-side trigger enforces it), so
    // it's also the destination workspace.
    const self = await requireBlock(tx, args.id)
    // A self-anchored move ("place X immediately before/after X") is a no-op
    // ONLY when X already lives under the target parent — then it's genuinely
    // already at its own position. We short-circuit here because `relocateBlock`
    // excludes the moving block from the sibling list and would otherwise fail
    // to find the anchor and throw. A self-anchored move to a DIFFERENT parent
    // is incoherent (X isn't a sibling of itself there); let it fall through so
    // the normal anchor-not-found lookup throws rather than silently dropping it.
    if (
      (args.position.kind === 'after' || args.position.kind === 'before') &&
      args.position.siblingId === args.id &&
      self.parentId === args.parentId
    ) {
      return
    }
    await relocateBlock(tx, self, args.parentId, args.position)
  },
})

/** Where a batch of moved blocks lands: a parent (`null` = workspace root)
 *  plus the placement of the FIRST block within that parent's child list.
 *  Later blocks follow it — see {@link moveBlocksInTx}. */
export interface MoveTarget {
  parentId: string | null
  position: InsertPosition
}

/** `ids` without repeats and without any block inside another of them, as `tx`
 *  sees the tree. */
const rootsAmong = async (tx: Tx, ids: readonly string[]): Promise<string[]> => {
  const picked = new Set(ids)
  const roots: string[] = []
  // Blocks known to be inside none of `picked`, so siblings share one walk.
  const outside = new Set<string>()
  for (const id of picked) {
    const path = new Set([id])
    let above = (await tx.get(id))?.parentId ?? null
    // `path` stops the walk on a corrupt parent cycle.
    while (above !== null && !picked.has(above) && !outside.has(above) && !path.has(above)) {
      path.add(above)
      above = (await tx.get(above))?.parentId ?? null
    }
    if (above !== null && above !== id && picked.has(above)) continue
    roots.push(id)
    for (const each of path) outside.add(each)
  }
  return roots
}

/**
 * Move `ids` to `target` inside `tx`, keeping their order, and return the ones
 * moved: a block inside another of them goes along with it, still under its own
 * parent. Every user-facing move (the move command, drag-and-drop, a cut
 * completed by paste) lands through here, inside the caller's one tx.
 *
 * The run's order keys come from one read of the destination's children. A
 * run anchored on its own first block, where that block already is, leaves it
 * in place, so a drop that changes nothing writes nothing.
 */
export const moveBlocksInTx = async (
  tx: Tx,
  ids: readonly string[],
  {parentId, position}: MoveTarget,
): Promise<string[]> => {
  const roots = await rootsAmong(tx, ids)
  if (roots.length === 0) return roots
  const first = await requireBlock(tx, roots[0])
  const firstStays = 'siblingId' in position && position.siblingId === first.id && first.parentId === parentId
  const moving = firstStays ? roots.slice(1) : roots
  if (moving.length === 0) return roots
  const keys = await orderKeysForInsert(
    tx, parentId, first.workspaceId, firstStays ? {kind: 'after', siblingId: first.id} : position, moving.length, moving,
  )
  for (const [n, id] of moving.entries()) await tx.move(id, {parentId, orderKey: keys[n]})
  return roots
}

// ──── setOrderKey (direct) ────

export const setOrderKey = defineMutator<{id: string; orderKey: string}, void>({
  name: 'core.setOrderKey',
  argsSchema: z.object({id: z.string(), orderKey: z.string()}),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `setOrderKey ${id}`,
  apply: async (tx, {id, orderKey}) => {
    const before = await requireBlock(tx, id)
    await tx.move(id, {parentId: before.parentId, orderKey})
  },
})

// ──── outline gestures: indent / outdent / moveVertical ────

/** Derived-order gestures supply their drawn anchor. Outline order resolves its
 *  neighbours in the transaction, including a retained hidden subject. `core.move` always takes an explicit structural position. */
const propertyDisplayArg = {propertyDisplay: propertyDisplayScopeSchema.optional()}
const memberIds = z.array(z.string()).optional()

/** A view selects eligible children. Their relative order comes from the writing transaction. */
async function outlineChildren(tx: Tx, parentId: string | null, workspaceId: string, propertyDisplay: PropertyDisplayScopeLevels | undefined, members?: string[]) {
  if (!members) {
    const siblings = await visibleChildrenOf(tx, parentId, workspaceId, displayScopeOf({propertyDisplay}))
    return {listed: siblings, siblings}
  }
  const siblings = await tx.childrenOf(parentId, workspaceId)
  const included = new Set(members)
  return {listed: siblings.filter(row => included.has(row.id)), siblings}
}

/** `siblings` with the gesture's subject on it, and its index: a subject the
 *  drawn list leaves out goes where the outline draws it (`unlistedIndexAmong`,
 *  the rule `BlockChildren` and the selection walkers use). */
const withSubject = (
  siblings: readonly BlockData[],
  self: BlockData,
): {siblings: BlockData[]; index: number} => {
  const listed = siblings.findIndex(s => s.id === self.id)
  if (listed >= 0) return {siblings: [...siblings], index: listed}
  const index = unlistedIndexAmong(siblings, self)
  return {siblings: [...siblings.slice(0, index), self, ...siblings.slice(index)], index}
}

// ──── indent ────

const drawnAnchorSchema = z.object({parentId: z.string().nullable(), siblingId: z.string(), boundaryId: z.string().optional(), foreignRootId: z.string().optional()})
export type DrawnAnchor = z.infer<typeof drawnAnchorSchema>

/** Only live rows still under the parent drawn at dispatch can participate in a relative write. */
export const liveChildAt = async (tx: Tx, id: string, parentId: string | null, ...boundaries: (string | undefined)[]) => {
  const row = await tx.get(id)
  if (row?.parentId !== parentId || row.deleted) return null
  for (const root of new Set(boundaries)) {
    if (root !== undefined && !await tx.isDescendantOf(id, root)) return null
  }
  return row
}

/** Captures the parent and roots the block must still be inside when the gesture writes. */
export interface OccurrenceEdge {
  readonly boundaryId?: string
  readonly foreignRootId?: string
  readonly currentRow: (tx: Tx) => Promise<BlockData | null>
}

export function captureOccurrenceEdge(
  id: string, parentId: string | null, {boundaryId, foreignRootId}: Omit<OccurrenceEdge, 'currentRow'> = {},
): OccurrenceEdge {
  return {boundaryId, foreignRootId, currentRow: tx => liveChildAt(tx, id, parentId, boundaryId, foreignRootId)}
}

/** `subjectParent` is the drawn parent before the gesture, including for an outdent or a move between parents. */
async function anchoredSubject(tx: Tx, id: string, anchor: DrawnAnchor, subjectParent: string | null) {
  const sibling = await liveChildAt(tx, anchor.siblingId, anchor.parentId)
  return sibling ? liveChildAt(tx, id, subjectParent, anchor.boundaryId, anchor.foreignRootId) : null
}

interface IndentArgs {
  members?: string[]
  anchor?: DrawnAnchor
  id: string
  /** The display scope of the surface the gesture ran in (see the section
   *  note above). */
  propertyDisplay?: PropertyDisplayScopeLevels
}

export const indent = defineMutator<IndentArgs, void>({
  name: 'core.indent',
  argsSchema: z.object({id: z.string(), members: memberIds, anchor: drawnAnchorSchema.optional(), ...propertyDisplayArg}),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `indent ${id}`,
  apply: async (tx, {id, propertyDisplay, anchor, members}) => {
    if (anchor) {
      const self = await anchoredSubject(tx, id, anchor, anchor.parentId)
      if (!self) return
      await relocateBlock(tx, self, anchor.siblingId, {kind: 'last'})
      await revealChildren(tx, anchor.siblingId)
      return
    }
    const self = await requireBlock(tx, id)
    if (self.parentId === null) {
      // No parent — can't indent the root. Legacy was a no-op here.
      return
    }
    const {listed} = await outlineChildren(tx, self.parentId, self.workspaceId, propertyDisplay, members)
    const {siblings, index: ix} = withSubject(listed, self)
    if (ix <= 0) return  // no previous sibling — no-op
    const newParent = siblings[ix - 1]
    const newParentChildren = await tx.childrenOf(newParent.id)
    const orderKey = keyAtEnd(newParentChildren.at(-1)?.orderKey ?? null)
    await tx.move(id, {parentId: newParent.id, orderKey})
    await revealChildren(tx, newParent.id)
  },
})

// ──── outdent ────

interface OutdentArgs {
  parentMembers?: string[]
  anchor?: DrawnAnchor
  id: string
  /** Optional surface boundary — the root of the visible subtree the
   *  caller renders (the panel's zoom root on the main outline, a
   *  backlink entry's shown block, …). If `self.parentId === scopeRootId`,
   *  outdent is a no-op — the block is a direct child of the surface's
   *  root and outdenting would move it outside the visible scope (or to
   *  the workspace root for root-level views). Returns `false` in that
   *  case so callers can fall back. */
  scopeRootId?: string
  /** See {@link IndentArgs.propertyDisplay}. */
  propertyDisplay?: PropertyDisplayScopeLevels
}

export const outdent = defineMutator<OutdentArgs, boolean>({
  name: 'core.outdent',
  argsSchema: z.object({
    id: z.string(),
    scopeRootId: z.string().optional(),
    anchor: drawnAnchorSchema.optional(),
    parentMembers: memberIds,
    ...propertyDisplayArg,
  }),
  resultSchema: z.boolean(),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `outdent ${id}`,
  apply: async (tx, {id, scopeRootId, propertyDisplay, anchor, parentMembers}) => {
    const self = anchor ? await anchoredSubject(tx, id, anchor, anchor.siblingId) : await requireBlock(tx, id)
    if (!self || self.parentId === null) return false
    // Refuse to outdent past the surface boundary — a direct child of
    // `scopeRootId` would otherwise pop out to the grandparent (or
    // workspace root), exiting the visible scope.
    if (scopeRootId !== undefined && self.parentId === scopeRootId) return false
    const parent = await requireBlock(tx, self.parentId)
    // Move under grandparent, positioned right after current parent.
    // tx.childrenOf(null) enumerates root-level siblings of the pinned
    // workspace, so the same logic works for both nested and root
    // outdents — no root-level approximation needed.
    const grandparent = parent.parentId
    // Pass self.workspaceId so the null-grandparent case scopes
    // correctly even before this tx pins a workspace.
    const {listed, siblings: grandSiblings} = await outlineChildren(tx, grandparent, self.workspaceId, propertyDisplay, parentMembers)
    // The anchor — the current parent — isn't on the caller's list (a hidden
    // parent, or a stale read): a no-op, not a fallback to the grandparent's
    // end, which would be exactly the silent relocation this rule prevents.
    if (!listed.some(s => s.id === parent.id)) return false
    const parentIx = grandSiblings.findIndex(s => s.id === parent.id)
    // Place the outdented block immediately after its parent (between the
    // parent and the parent's next sibling), breaking a tie by re-keying the
    // run when the parent shares an order_key with its next grand-sibling (A1).
    const orderKey = anchor
      ? await orderKeyForInsert(tx, grandparent, self.workspaceId, {kind: 'after', siblingId: parent.id})
      : await keyImmediatelyAfter(tx, grandparent, grandSiblings, parentIx)
    await tx.move(id, {parentId: grandparent, orderKey})
    return true
  },
})

// ──── moveVertical ────

const moveAnchorSchema = drawnAnchorSchema.extend({fromParentId: z.string().optional()})

interface MoveVerticalArgs {
  members?: string[]
  parentMembers?: string[]
  anchor?: z.infer<typeof moveAnchorSchema>
  id: string
  /** -1 = up (toward the top of the visible list), +1 = down. */
  direction: -1 | 1
  /** Surface boundary — the root of the visible subtree (see the
   *  `outdent` mutator and `BlockContextType.scopeRootId`). The block
   *  never moves above/below this root, and a direct child of it won't
   *  cross out of the scope. */
  scopeRootId?: string
  /** See {@link IndentArgs.propertyDisplay}. */
  propertyDisplay?: PropertyDisplayScopeLevels
}

/**
 * Move a block one step up or down in the visible outline, WITHOUT ever
 * changing its indentation. Within a sibling list it swaps with the
 * adjacent sibling; when it is the first/last child of its parent it
 * moves into the neighbouring sibling subtree at the SAME depth it
 * already had:
 *
 *     a            a
 *       b            b
 *         c            c
 *     d     ──▶      e   (move e up → a's last child; e stays depth 1)
 *       e          d
 *
 * Rules (up; down mirrors):
 *  - has a previous sibling          → swap before it (same parent);
 *  - first child, parent has a
 *    previous sibling Q              → become Q's last child — same depth
 *                                      the block already had. Q is
 *                                      revealed if collapsed, mirroring
 *                                      how `indent` reveals a collapsed
 *                                      new parent;
 *  - first child, parent is itself   → no-op. The only one-step-up slot
 *    the first child                   would be a shallower level, and
 *                                      moveVertical never outdents.
 *
 * Indentation is invariant: every move keeps the block at its original
 * depth, so it never pops out to / into a shallower or deeper level.
 * Bounded by `scopeRootId`: the scope root never moves, and a first/last
 * direct child of it won't cross out. Returns whether anything moved so
 * callers can no-op cleanly.
 */
export const moveVertical = defineMutator<MoveVerticalArgs, boolean>({
  name: 'core.moveVertical',
  argsSchema: z.object({
    id: z.string(),
    direction: z.union([z.literal(-1), z.literal(1)]),
    scopeRootId: z.string().optional(),
    anchor: moveAnchorSchema.optional(),
    members: memberIds,
    parentMembers: memberIds,
    ...propertyDisplayArg,
  }),
  resultSchema: z.boolean(),
  scope: ChangeScope.BlockDefault,
  describe: ({id, direction}) => `move ${id} ${direction === -1 ? 'up' : 'down'}`,
  apply: async (tx, {id, direction, scopeRootId, propertyDisplay, anchor, members, parentMembers}) => {
    if (anchor) {
      const self = await anchoredSubject(tx, id, anchor, anchor.fromParentId ?? anchor.parentId)
      if (!self) return false
      if (anchor.fromParentId !== undefined) {
        if (!await liveChildAt(tx, anchor.fromParentId, anchor.parentId)) return false
        await relocateBlock(tx, self, anchor.siblingId, {kind: direction < 0 ? 'last' : 'first'})
        await revealChildren(tx, anchor.siblingId)
      } else {
        await relocateBlock(tx, self, anchor.parentId, {kind: direction < 0 ? 'before' : 'after', siblingId: anchor.siblingId})
      }
      return true
    }
    const self = await requireBlock(tx, id)
    if (self.parentId === null) return false
    // The scope root anchors the view; it can't move within itself.
    if (scopeRootId !== undefined && id === scopeRootId) return false

    const {listed, siblings: stored} = await outlineChildren(tx, self.parentId, self.workspaceId, propertyDisplay, members)
    const {siblings, index: idx} = withSubject(listed, self)

    const up = direction === -1
    const hasAdjacentSibling = up ? idx > 0 : idx < siblings.length - 1
    if (hasAdjacentSibling) {
      // One-step swap with the adjacent sibling: re-insert `self` IMMEDIATELY
      // before (up) / after (down) that neighbour on the sibling list with
      // `self` removed. Going through `keyImmediatelyBefore/After` lands `self`
      // exactly adjacent even across a tie — where the slot has to be opened by
      // re-keying — instead of widening past the whole tied run (which would
      // overshoot the swap by a slot).
      const adjacent = siblings[up ? idx - 1 : idx + 1]
      const others = stored.filter(s => s.id !== id)
      const anchor = others.findIndex(s => s.id === adjacent.id)
      const orderKey = up
        ? await keyImmediatelyBefore(tx, self.parentId, others, anchor)
        : await keyImmediatelyAfter(tx, self.parentId, others, anchor)
      await tx.move(id, {parentId: self.parentId, orderKey})
      return true
    }

    // Edge of the sibling list — move into the neighbouring sibling subtree at
    // the same depth. Cross-parent moves are bounded by the visible surface, so
    // they need a scope root; without one (e.g. a bridge run-action with no UI
    // context) the edge is a no-op, matching the previous reorder behaviour. If
    // the parent has no neighbouring sibling, the only one-step slot would be a
    // shallower level (changing indentation), so it's also a no-op.
    if (scopeRootId === undefined || self.parentId === scopeRootId) return false
    const parent = await requireBlock(tx, self.parentId)
    const {listed: parentSiblings} = await outlineChildren(tx, parent.parentId, self.workspaceId, propertyDisplay, parentMembers)
    const pIdx = parentSiblings.findIndex(s => s.id === parent.id)
    // The parent isn't on the caller's list (a hidden parent, or a stale read).
    // Without this guard the DOWN branch reads `parentSiblings[-1 + 1]`,
    // adopting the first VISIBLE sibling as the new parent.
    if (pIdx < 0) return false
    const neighbourParent = up ? parentSiblings[pIdx - 1] : parentSiblings[pIdx + 1]
    if (!neighbourParent) return false
    // Moving INTO a neighbouring subtree reveals it if collapsed, so the block
    // stays visible.
    await revealChildren(tx, neighbourParent.id)
    await relocateBlock(tx, self, neighbourParent.id, up ? {kind: 'last'} : {kind: 'first'})
    return true
  },
})

// ──── split ────

/** Where the new block goes, and so which half of the text it takes:
 *  - `siblingBefore`: just before the original, holding `before`; the
 *    original keeps `after`, and its children.
 *  - `firstChild`: the original's first child, holding `after`; the original
 *    keeps `before`. For a scope root, whose preceding sibling is outside the
 *    surface the user is looking at. */
export const SPLIT_PLACEMENTS = ['siblingBefore', 'firstChild'] as const
export type SplitPlacement = typeof SPLIT_PLACEMENTS[number]

interface SplitArgs {
  id: string
  /** The text before the cut. */
  before: string
  /** The text after the cut. */
  after: string
  /** Defaults to `siblingBefore`. */
  placement?: SplitPlacement
  /** The first drawn child when the view leaves earlier children out. */
  firstChildBeforeId?: string
}

const splitIntoSiblingBefore = async (tx: Tx, self: BlockData, before: string, after: string): Promise<string> => {
  await tx.update(self.id, {content: after})
  // Compute order_key for the new prefix sibling — between self and
  // its previous sibling. Pass self.workspaceId for the null-parent
  // case so the root-sibling lookup is workspace-scoped (the
  // pinned-meta would also work here since tx.update above already
  // pinned, but the explicit pass is clearer and less brittle).
  const siblings = await tx.childrenOf(self.parentId, self.workspaceId)
  const ix = siblings.findIndex(s => s.id === self.id)

  // The prefix sibling must sort IMMEDIATELY before `self` at its current
  // position. When `self` ties with its predecessor there's no key strictly
  // between them, so `keyImmediatelyBefore` breaks the tie (re-keying `self`
  // and its tied successors just past the run) to open the slot — keeping a
  // mid-run split in place instead of overshooting its successors, and never
  // throwing/rolling back the typed edit. (`ix < 0` only on a stale read.)
  const orderKey = ix < 0
    ? keyBetween(null, self.orderKey)
    : await keyImmediatelyBefore(tx, self.parentId, siblings, ix)
  return tx.create({
    workspaceId: self.workspaceId,
    parentId: self.parentId,
    orderKey,
    content: before,
  })
}

const splitIntoFirstChild = async (tx: Tx, self: BlockData, before: string, after: string, firstChildBeforeId?: string): Promise<string> => {
  await tx.update(self.id, {content: before})
  const position = firstChildBeforeId === undefined ? {kind: 'first' as const} : {kind: 'before' as const, siblingId: firstChildBeforeId}
  return tx.run(createChild, {parentId: self.id, content: after, position, revealParent: true})
}

export const split = defineMutator<SplitArgs, string>({
  name: 'core.split',
  argsSchema: z.object({
    id: z.string(),
    before: z.string(),
    after: z.string(),
    placement: z.enum(SPLIT_PLACEMENTS).optional(),
    firstChildBeforeId: z.string().optional(),
  }),
  resultSchema: z.string(),
  scope: ChangeScope.BlockDefault,
  describe: ({id}) => `split ${id}`,
  // Callers pass the live `before`/`after` strings (e.g. from CodeMirror's
  // current doc, sliced at the cursor). The mutator does NOT slice
  // self.content — debounced editors can leave SQL stale, and slicing
  // there would split the wrong text and lose the live edits.
  apply: async (tx, {id, before, after, placement = 'siblingBefore', firstChildBeforeId}) => {
    const self = await requireBlock(tx, id)
    const newId = placement === 'firstChild'
      ? await splitIntoFirstChild(tx, self, before, after, firstChildBeforeId)
      : await splitIntoSiblingBefore(tx, self, before, after)
    const [beforeId, afterId] = placement === 'firstChild' ? [id, newId] : [newId, id]
    tx.emitEvent(CORE_BLOCK_SPLIT_EVENT, {
      workspaceId: self.workspaceId,
      blockId: id,
      content: before + after,
      pieces: [
        {blockId: beforeId, start: 0, end: before.length},
        {blockId: afterId, start: before.length, end: before.length + after.length},
      ],
    })
    return newId
  },
})

// ──── merge ────

export type { ContentStrategy } from './blockMerge'

const contentStrategySchema = z.union([
  z.literal('concat'),
  z.literal('keepTarget'),
  z.object({separator: z.string()}),
])

interface MergeArgs {
  /** The block that absorbs the other's content + properties + children. */
  intoId: string
  /** The block whose data folds into the target, then soft-deleted. */
  fromId: string
  /** How to combine content. Defaults to `'concat'` for back-compat. */
  contentStrategy?: ContentStrategy
}

export const merge = defineMutator<MergeArgs, void>({
  name: 'core.merge',
  argsSchema: z.object({
    intoId: z.string(),
    fromId: z.string(),
    contentStrategy: contentStrategySchema.optional(),
  }),
  scope: ChangeScope.BlockDefault,
  describe: ({intoId, fromId}) => `merge ${fromId} → ${intoId}`,
  apply: async (tx, {intoId, fromId, contentStrategy = 'concat'}) => {
    const into = await requireBlock(tx, intoId)
    const from = await requireBlock(tx, fromId)
    await mergeBlocksInTx(tx, {into, from, contentStrategy})
  },
})

// ──── Bundle ────

/** All kernel mutators in one array — registered with `Repo` by
 *  `repo.setFacetRuntime` (or the bootstrapping helper that supplies
 *  the facet runtime). Typed as `AnyMutator[]` because the mutators
 *  have heterogeneous `Args`/`Result` shapes; precise types stay at
 *  the per-mutator definition sites and reach callers through the
 *  `MutatorRegistry` augmentation. */
export const KERNEL_MUTATORS: ReadonlyArray<AnyMutator> = [
  setContent,
  setProperty,
  deleteBlock,
  restoreBlock,
  createChild,
  createSiblingAbove,
  createSiblingBelow,
  insertChildren,
  move,
  setOrderKey,
  indent,
  outdent,
  moveVertical,
  split,
  merge,
]

// ──── Type registry augmentation ────

/** Register every kernel mutator with `MutatorRegistry` so call sites
 *  using `repo.mutate.<name>(args)` and `repo.mutate['core.<name>'](args)`
 *  get precise arg + result types without `as` casts. Plugins extend the
 *  same interface from their own module per §12.1. */
declare module '@/data/api' {
  interface MutatorRegistry {
    'core.setContent': typeof setContent
    'core.setProperty': typeof setProperty
    'core.delete': typeof deleteBlock
    'core.restore': typeof restoreBlock
    'core.createChild': typeof createChild
    'core.createSiblingAbove': typeof createSiblingAbove
    'core.createSiblingBelow': typeof createSiblingBelow
    'core.insertChildren': typeof insertChildren
    'core.move': typeof move
    'core.setOrderKey': typeof setOrderKey
    'core.indent': typeof indent
    'core.outdent': typeof outdent
    'core.moveVertical': typeof moveVertical
    'core.split': typeof split
    'core.merge': typeof merge
  }
}
