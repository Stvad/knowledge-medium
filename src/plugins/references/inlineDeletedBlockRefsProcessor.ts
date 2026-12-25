/**
 * Same-tx processor: when a block is deleted, inline its content into the
 * blocks that referenced it via `((id))` syntax.
 *
 * Without this, deleting a block leaves every `((deletedId))`,
 * `!((deletedId))`, and `[label](((deletedId)))` mark in other blocks
 * pointing at a tombstone — a dangling reference that renders as nothing
 * useful. This processor rewrites those marks in place to the text they
 * displayed (the deleted block's content, or the aliased label) and drops
 * the now-stale block-ref entries from each referrer's `references` array,
 * atomically with the originating delete tx.
 *
 * It watches `CORE_BLOCK_DELETED_EVENT`, emitted by the `core.delete`
 * mutator for each freshly soft-deleted block in the subtree. The reason
 * to run same-tx (rather than post-commit, like `parseReferences`) is undo
 * coherence: the referrer rewrites land in the same snapshot/undo entry as
 * the delete, so one undo restores both, and referrers never transiently
 * show a dangling ref.
 *
 * Transitive deletes: a deleted block's own content may reference another
 * block deleted in the same tx (e.g. deleting a subtree where a child
 * embeds a sibling). `apply` collects every deleted block's content up
 * front and resolves those nested refs (`resolveInlineContent`) before
 * inlining — otherwise post-commit `parseReferences` would re-derive a
 * brand-new dangling ref from the inlined text, the exact failure mode this
 * feature exists to prevent. Only a reference cycle among deleted blocks
 * leaves a mark behind, where the cited text is already around it.
 *
 * One row shape is exempt: a property VALUE child keeps its dangling
 * `((deletedId))` rather than being inlined — see `isPropertyValueRow`.
 */

import {
  CORE_BLOCK_DELETED_EVENT,
  defineSameTxProcessor,
  normalizeReferences,
  type BlockData,
  type BlockReference,
  type CoreBlockDeletedEvent,
  type SameTxCtx,
} from '@/data/api'
import {
  deriveReferenceColumns,
  sameTxReferenceTargetLookups,
} from '@/data/internals/referenceTargetProcessor'
import { isPropertyFieldRow, isPropertyValueRow } from '@/data/propertyChildren'
import { inlineBlockRefs } from './referenceParser.ts'
import { hasSourceContent, takesTextEdit } from '@/data/blockTypes'

export const INLINE_DELETED_BLOCK_REFERENCES_PROCESSOR =
  'references.inlineDeletedBlockReferences'

export const SELECT_LIVE_REFERENCE_SOURCE_IDS_SQL = `
  SELECT DISTINCT br.source_id AS id
  FROM block_references br
  JOIN blocks source ON source.id = br.source_id
  WHERE br.workspace_id = ?
    AND br.target_id = ?
    AND source.deleted = 0
  ORDER BY source.order_key, source.id
`

/** True for a `references` entry that came from `((id))` block-ref syntax
 *  in content, to a block in `deleted`: those project to `{id, alias: id}` with
 *  no `sourceField` (see the reference parser). Wikilink refs (`alias !== id`)
 *  and property-derived refs (`sourceField` set) to the same id are NOT block
 *  refs — we only rewrote block-ref content, so those entries stay. */
const isContentBlockRefInto = (ref: BlockReference, deleted: ReadonlyMap<string, string>): boolean =>
  deleted.has(ref.id) && ref.alias === ref.id && ref.sourceField === undefined

/** The text to splice in for refs to `id`: its own content with refs to the
 *  other blocks deleted in this tx already inlined.
 *
 *  A ref to a block whose text is being resolved (`stack`) stays a mark: the
 *  result lands inside that text. So one resolution's `memo` holds texts cut
 *  short by the blocks around them, and must not answer for another.
 *
 *  ACCEPTED: recurses once per link, so a genuine chain of a few thousand
 *  deleted blocks, each citing the next, overflows and refuses the delete. */
const resolveInlineContent = (
  id: string,
  deletedContent: ReadonlyMap<string, string>,
  memo = new Map<string, string>(),
  stack = new Set<string>(),
): string => {
  const cached = memo.get(id)
  if (cached !== undefined) return cached
  stack.add(id)
  const resolved = inlineBlockRefs(deletedContent.get(id) ?? '', otherId =>
    stack.has(otherId) || !deletedContent.has(otherId)
      ? undefined
      : resolveInlineContent(otherId, deletedContent, memo, stack))
  stack.delete(id)
  memo.set(id, resolved)
  return resolved
}

// `isPropertyValueRow` (shared, `@/data/propertyChildren`): such a row's
// `((targetId))` content IS the property's value, so inlining would rewrite
// it to prose, clear the derived column the projection reads, and drop the
// key from the owner's cell at the next projection — with the id gone,
// irreversibly. The cell era did the opposite: a deleted target left a
// dangling reference and the property RETAINED. Since delete is soft,
// `((deletedId))` stays restorable, so keeping it dangling is both the old
// semantics and the recoverable choice (#404 item 4). Inlining's principle
// still holds, it just resolves differently here: prose wants readable TEXT
// preserved, a typed value wants IDENTITY preserved.

const inlineSource = async (
  ctx: SameTxCtx,
  sourceId: string,
  deletedContent: ReadonlyMap<string, string>,
  inlineTextOf: (blockId: string) => string | undefined,
): Promise<void> => {
  const tx = ctx.tx
  const current = await tx.get(sourceId)
  if (!takesTextEdit(current)) return
  // Property machinery keeps its dangling ref rather than being inlined —
  // restorable, and still carrying the property. Both levels qualify, for the
  // same identity-preserving reason: a VALUE row's `((deletedId))` is the
  // property's value, and a FIELD row's `((deletedId))` is the property's
  // identity on its owner (that one bites when the deleted block is the
  // DEFINITION — every field row keyed to it is an ordinary referrer).
  if (await isPropertyValueRow(tx, current)) return
  if (await isPropertyFieldRow(tx, current)) return

  const nextContent = inlineBlockRefs(current.content, inlineTextOf)
  const nextReferences = normalizeReferences(
    current.references.filter(ref => !isContentBlockRefInto(ref, deletedContent)),
  )

  const patch: Partial<Pick<BlockData, 'content' | 'references' | 'referenceTargetId' | 'isFieldForm'>> = {}
  if (nextContent !== current.content) {
    patch.content = nextContent
    // `core.deriveReferenceTarget` already ran earlier in this same tx pass
    // and stamped both local columns from the PRE-inline content. A
    // whole-block `((deletedId))` row would otherwise keep
    // `referenceTargetId: deletedId` even though content is now plain
    // inlined text (or, rarely, itself an exact reference) — recompute from
    // the rewritten content so the columns and content never disagree.
    const lookups = sameTxReferenceTargetLookups(tx)
    const derived = await deriveReferenceColumns(nextContent, current.workspaceId, lookups)
    // Always an update of an existing row (never a create): an
    // unresolvable alias (`undefined`) clears the column.
    const nextTargetId = derived.targetId ?? null
    if ((current.referenceTargetId ?? null) !== nextTargetId) {
      patch.referenceTargetId = nextTargetId
    }
    if ((current.isFieldForm ?? false) !== derived.isFieldForm) {
      patch.isFieldForm = derived.isFieldForm
    }
  }
  if (JSON.stringify(nextReferences) !== JSON.stringify(current.references)) {
    patch.references = nextReferences
  }
  if (Object.keys(patch).length === 0) return
  // skipMetadata: this is bookkeeping triggered by someone else's delete,
  // not a user edit of the referrer — don't float it to the top of "recent".
  await tx.update(current.id, patch, {skipMetadata: true})
}

export const inlineDeletedBlockRefsProcessor = defineSameTxProcessor({
  name: INLINE_DELETED_BLOCK_REFERENCES_PROCESSOR,
  watches: {kind: 'event', events: [CORE_BLOCK_DELETED_EVENT]},
  apply: async (event, ctx) => {
    // Every block deleted in this tx first (soft-delete leaves `content`
    // intact, so staged rows still carry the text), so that nested refs
    // between them resolve.
    const deletedContent = new Map<string, string>()
    const sourceIds = new Set<string>()
    for (const emitted of event.emittedEvents) {
      const {blockId, workspaceId} = emitted.payload as CoreBlockDeletedEvent
      const block = await ctx.tx.get(blockId)
      // Its citations stay dangling and restorable: spliced into prose, source
      // would be parsed as prose.
      if (block !== null && hasSourceContent(block)) continue
      deletedContent.set(blockId, block?.content ?? '')
      const sources = await ctx.db.getAll<{id: string}>(
        SELECT_LIVE_REFERENCE_SOURCE_IDS_SQL,
        [workspaceId, blockId],
      )
      for (const {id} of sources) sourceIds.add(id)
    }

    const resolved = new Map<string, string>()
    const inlineTextOf = (blockId: string): string | undefined => {
      if (!deletedContent.has(blockId)) return undefined
      const text = resolved.get(blockId) ?? resolveInlineContent(blockId, deletedContent)
      resolved.set(blockId, text)
      return text
    }
    for (const id of sourceIds) await inlineSource(ctx, id, deletedContent, inlineTextOf)
  },
})
