/**
 * Narrow-dep invalidation for kernel queries.
 *
 * Each channel is keyed to a dimension a query actually filters on, so a
 * UiState write does not wake every workspace-scoped handle.
 *
 * Channels emitted by this rule:
 *
 *   typedBlocks (`core.byType` / `core.typedBlocks`):
 *   - `typedBlocks.live`      — any block create / soft-delete / restore
 *                               (membership change in the live set)
 *   - `typedBlocks.type`      — block_types index changed for (ws, type)
 *   - `typedBlocks.property`  — a property value changed for (ws, name)
 *   - `typedBlocks.reference` — incoming-edge set changed for (ws, target)
 *   - `typedBlocks.referenceField` — same, sourceField-granular
 *   - `typedBlocks.structure` — a known block's parent/workspace/live
 *                               shape changed (for id projections that
 *                               walk ancestor chains)
 *   - `typedBlocks.refsOf`    — a known block's outgoing reference set
 *                               changed (for aggregate context queries)
 *   - `typedBlocks.typesOf`   — a known block's type set changed, or the
 *                               block entered or left the live set, typed
 *                               or not (for queries that read the types of
 *                               the blocks they show, or would show)
 *   - `typedBlocks.label`     — content or alias changed for a known
 *                               block used as a display label
 *
 *   alias index (`core.aliasLookup` / `core.aliasMatches` /
 *   `core.aliasesInWorkspace`):
 *   - `kernel.aliases`        — block_aliases set changed in (ws) — the
 *                               `alias` property differs across the diff,
 *                               or a row with non-empty aliases entered
 *                               or left the live set
 *
 *   content scans (`core.searchByContent` / `core.recentBlocks`):
 *   - `kernel.content`        — content edited or live-set membership
 *                               changed in (ws). Recent-block ordering
 *                               by `updated_at` is intentionally NOT a
 *                               trigger — bumping recency on every
 *                               UiState property write would put us
 *                               back at the workspace-broad cost.
 *
 * Per-row deps from `hydrateBlocks` already cover updates to rows that
 * are currently in the result; these channels close the gap for rows
 * that *could enter or leave* the result.
 *
 * The rule runs via `collectFromSnapshots` on both the fast tx path and the
 * Layout B sync observer, so local and sync-applied writes fire the same
 * channels from one code path.
 */

import type { ChangeSnapshot, InvalidationRule } from '@/data/invalidation.js'
import {
  KERNEL_ALIASES_CHANNEL,
  KERNEL_CONTENT_CHANNEL,
  TYPED_BLOCKS_LABEL_CHANNEL,
  TYPED_BLOCKS_LIVE_CHANNEL,
  TYPED_BLOCKS_PROPERTY_CHANNEL,
  TYPED_BLOCKS_MOVES_CHANNEL,
  TYPED_BLOCKS_PROPERTY_ROWS_CHANNEL,
  TYPED_BLOCKS_REFERENCE_CHANNEL,
  TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL,
  TYPED_BLOCKS_REFS_OF_CHANNEL,
  TYPED_BLOCKS_STRUCTURE_CHANNEL,
  TYPED_BLOCKS_TYPE_CHANNEL,
  TYPED_BLOCKS_TIMESTAMP_CHANNEL,
  TYPED_BLOCKS_TYPES_OF_CHANNEL,
  typedBlocksTimestampKey,
  kernelAliasesKey,
  kernelContentKey,
  typedBlocksLabelKey,
  typedBlocksLiveKey,
  typedBlocksPropertyKey,
  typedBlocksReferenceFieldKey,
  typedBlocksReferenceKey,
  typedBlocksRefsOfKey,
  typedBlocksStructureKey,
  typedBlocksTypeKey,
  typedBlocksTypesOfKey,
} from '@/data/invalidation.js'

const SEP = '\u0000'

/** Property name that holds the type list. Mirrors `typesProp.name` from
 *  `data/properties.ts`; duplicated here so this module stays free of the
 *  property-schema surface (which transitively pulls in codecs etc.). */
const TYPES_PROPERTY_NAME = 'types'

/** Property name that holds the alias list. Mirrors `aliasesProp.name`
 *  from `data/properties.ts`; duplicated for the same
 *  reason as `TYPES_PROPERTY_NAME`. The kernel `block_aliases` trigger
 *  derives the index from this exact property key — keeping the rule
 *  in sync with the schema. */
const ALIAS_PROPERTY_NAME = 'alias'

/** True iff `properties.alias` decodes to at least one string entry —
 *  exactly the predicate the `block_aliases` triggers use to gate
 *  inserts (`typeof(je.value) = 'text'` in `clientSchema.ts`). The
 *  empty string is intentionally included: the trigger indexes it, so
 *  an alias-keyed query subscribed to `kernel.aliases` must wake when a
 *  row carrying `alias: ['']` enters/leaves the live set or it would
 *  silently miss block_aliases updates. */
const hasAlias = (
  properties: Readonly<Record<string, unknown>> | undefined,
): boolean => {
  if (!properties) return false
  const raw = properties[ALIAS_PROPERTY_NAME]
  if (!Array.isArray(raw)) return false
  return raw.some(v => typeof v === 'string')
}

const decodeTypes = (
  properties: Readonly<Record<string, unknown>> | undefined,
): readonly string[] => {
  if (!properties) return []
  const raw = properties[TYPES_PROPERTY_NAME]
  if (!Array.isArray(raw)) return []
  return raw.filter((t): t is string => typeof t === 'string')
}

export const encodedEqual = (a: unknown, b: unknown): boolean => {
  if (a === b) return true
  if (a === undefined || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

type Emit = (channel: string, key: string) => void

const emitTypeChannel = (
  emit: Emit,
  emitted: Set<string>,
  workspaceId: string,
  type: string,
): void => {
  const key = typedBlocksTypeKey(workspaceId, type)
  if (emitted.has(key)) return
  emitted.add(key)
  emit(TYPED_BLOCKS_TYPE_CHANNEL, key)
}

const emitPropertyChannel = (
  emit: Emit,
  emitted: Set<string>,
  workspaceId: string,
  name: string,
): void => {
  const key = typedBlocksPropertyKey(workspaceId, name)
  if (emitted.has(key)) return
  emitted.add(key)
  emit(TYPED_BLOCKS_PROPERTY_CHANNEL, key)
}

const emitReferenceChannels = (
  emit: Emit,
  emittedTargets: Set<string>,
  emittedFields: Set<string>,
  workspaceId: string,
  targetId: string,
  sourceField: string | undefined,
): void => {
  const targetKey = typedBlocksReferenceKey(workspaceId, targetId)
  if (!emittedTargets.has(targetKey)) {
    emittedTargets.add(targetKey)
    emit(TYPED_BLOCKS_REFERENCE_CHANNEL, targetKey)
  }
  // Field-specific channel keyed by `sourceField ?? ''`. Content refs
  // store as `''` in `block_references.source_field`, and a typed query
  // with `referencedBy: {id, sourceField: ''}` is the "content refs
  // only" filter — narrower than the broad target channel. Skipping
  // `''` here would silently drop those queries on the floor (their
  // dep is on the field channel; `kernelQueries.typedBlocks` doesn't
  // also subscribe to the broad one when `sourceField !== undefined`).
  const normalizedField = sourceField ?? ''
  const fieldKey = typedBlocksReferenceFieldKey(workspaceId, targetId, normalizedField)
  if (!emittedFields.has(fieldKey)) {
    emittedFields.add(fieldKey)
    emit(TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL, fieldKey)
  }
}

const emitBlockChannel = (
  emit: Emit,
  emitted: Set<string>,
  channel: string,
  keyOf: (workspaceId: string, blockId: string) => string,
  workspaceId: string,
  blockId: string | undefined,
): void => {
  if (!blockId) return
  const key = keyOf(workspaceId, blockId)
  if (emitted.has(key)) return
  emitted.add(key)
  emit(channel, key)
}

const refKey = (r: { id: string; sourceField?: string }): string =>
  `${r.id}${SEP}${r.sourceField ?? ''}`

const referenceSetChanged = (
  before: ReadonlyArray<{ id: string; sourceField?: string }>,
  after: ReadonlyArray<{ id: string; sourceField?: string }>,
): boolean => {
  if (before.length !== after.length) return true
  const beforeSet = new Set(before.map(refKey))
  for (const ref of after) {
    if (!beforeSet.has(refKey(ref))) return true
  }
  return false
}

/** Diff a single ChangeSnapshot and emit every channel this rule owns
 *  (typedBlocks.* + kernel.aliases + kernel.content). Pure — no side
 *  effects beyond `emit`. */
export const emitKernelInvalidations = (
  snapshot: ChangeSnapshot,
  emit: Emit,
  fallbackBlockId?: string,
): void => {
  const beforeLive = !!snapshot.before && !snapshot.before.deleted
  const afterLive = !!snapshot.after && !snapshot.after.deleted
  const blockId = snapshot.after?.id ?? snapshot.before?.id ?? fallbackBlockId

  // A field stamp classifies the row AND its children. A value can also move
  // between two parents without changing its own stamp, type or properties.
  const {before, after} = snapshot
  const fieldChanged = (before?.isFieldForm || after?.isFieldForm) && (
    before?.referenceTargetId !== after?.referenceTargetId ||
    before?.isFieldForm !== after?.isFieldForm ||
    before?.parentId !== after?.parentId ||
    before?.workspaceId !== after?.workspaceId
  )
  if (fieldChanged || (beforeLive && afterLive && before?.parentId !== after?.parentId)) {
    const channel = fieldChanged ? TYPED_BLOCKS_PROPERTY_ROWS_CHANNEL : TYPED_BLOCKS_MOVES_CHANNEL
    if (before?.workspaceId) emit(channel, before.workspaceId)
    if (after?.workspaceId && after.workspaceId !== before?.workspaceId) {
      emit(channel, after.workspaceId)
    }
  }

  const emittedTypes = new Set<string>()
  const emittedProps = new Set<string>()
  const emittedRefTargets = new Set<string>()
  const emittedRefFields = new Set<string>()
  const emittedAliases = new Set<string>()
  const emittedContent = new Set<string>()
  const emittedStructure = new Set<string>()
  const emittedRefsOf = new Set<string>()
  const emittedTypesOf = new Set<string>()
  const emittedLabels = new Set<string>()

  const emitAliasesOnce = (workspaceId: string): void => {
    if (emittedAliases.has(workspaceId)) return
    emittedAliases.add(workspaceId)
    emit(KERNEL_ALIASES_CHANNEL, kernelAliasesKey(workspaceId))
  }
  const emitContentOnce = (workspaceId: string): void => {
    if (emittedContent.has(workspaceId)) return
    emittedContent.add(workspaceId)
    emit(KERNEL_CONTENT_CHANNEL, kernelContentKey(workspaceId))
  }
  const emitStructure = (workspaceId: string): void => {
    emitBlockChannel(
      emit,
      emittedStructure,
      TYPED_BLOCKS_STRUCTURE_CHANNEL,
      typedBlocksStructureKey,
      workspaceId,
      blockId,
    )
  }
  const emitRefsOf = (workspaceId: string): void => {
    emitBlockChannel(
      emit,
      emittedRefsOf,
      TYPED_BLOCKS_REFS_OF_CHANNEL,
      typedBlocksRefsOfKey,
      workspaceId,
      blockId,
    )
  }
  const emitTypesOf = (workspaceId: string): void => {
    emitBlockChannel(
      emit,
      emittedTypesOf,
      TYPED_BLOCKS_TYPES_OF_CHANNEL,
      typedBlocksTypesOfKey,
      workspaceId,
      blockId,
    )
  }
  const emitLabel = (workspaceId: string): void => {
    emitBlockChannel(
      emit,
      emittedLabels,
      TYPED_BLOCKS_LABEL_CHANNEL,
      typedBlocksLabelKey,
      workspaceId,
      blockId,
    )
  }
  const emitLiveSideAxes = (side: NonNullable<ChangeSnapshot['before']>): void => {
    const workspaceId = side.workspaceId
    if (!workspaceId) return
    emit(TYPED_BLOCKS_LIVE_CHANNEL, typedBlocksLiveKey(workspaceId))
    for (const t of decodeTypes(side.properties)) {
      emitTypeChannel(emit, emittedTypes, workspaceId, t)
    }
    if (side.properties) {
      for (const name of Object.keys(side.properties)) {
        emitPropertyChannel(emit, emittedProps, workspaceId, name)
      }
    }
    if (side.references) {
      for (const ref of side.references) {
        emitReferenceChannels(
          emit,
          emittedRefTargets,
          emittedRefFields,
          workspaceId,
          ref.id,
          ref.sourceField,
        )
      }
    }
    emitContentOnce(workspaceId)
    emitStructure(workspaceId)
    emitRefsOf(workspaceId)
    emitTypesOf(workspaceId)
    emitLabel(workspaceId)
    if (hasAlias(side.properties)) emitAliasesOnce(workspaceId)
  }

  // Liveness or workspace changes are membership changes in at least
  // one workspace. Treat them as a departure from the old workspace and
  // an arrival in the new one so all per-axis indexed queries wake.
  if (
    beforeLive !== afterLive ||
    (beforeLive && afterLive && snapshot.before?.workspaceId !== snapshot.after?.workspaceId)
  ) {
    if (beforeLive && snapshot.before) emitLiveSideAxes(snapshot.before)
    if (afterLive && snapshot.after) emitLiveSideAxes(snapshot.after)
    return
  }

  // Both sides dead (e.g. an update on a soft-deleted row): nothing
  // observable to typed-blocks queries — they all skip deleted rows.
  if (!beforeLive || !afterLive) return

  // Both sides live: per-axis diff.
  const workspaceId = snapshot.after?.workspaceId ?? snapshot.before?.workspaceId
  if (!workspaceId) return

  if (snapshot.before?.parentId !== snapshot.after?.parentId) {
    emitStructure(workspaceId)
  }

  if (before?.createdAt !== after?.createdAt) {
    emit(TYPED_BLOCKS_TIMESTAMP_CHANNEL, typedBlocksTimestampKey(workspaceId, 'created'))
  }
  if (before?.userUpdatedAt !== after?.userUpdatedAt) {
    emit(TYPED_BLOCKS_TIMESTAMP_CHANNEL, typedBlocksTimestampKey(workspaceId, 'updated'))
  }

  const beforeTypes = decodeTypes(snapshot.before?.properties)
  const afterTypes = decodeTypes(snapshot.after?.properties)
  if (beforeTypes.length > 0 || afterTypes.length > 0) {
    const beforeTypeSet = new Set(beforeTypes)
    const afterTypeSet = new Set(afterTypes)
    const changed = [
      ...beforeTypes.filter(t => !afterTypeSet.has(t)),
      ...afterTypes.filter(t => !beforeTypeSet.has(t)),
    ]
    for (const t of changed) emitTypeChannel(emit, emittedTypes, workspaceId, t)
    if (changed.length > 0) emitTypesOf(workspaceId)
  }

  const beforeProps = snapshot.before?.properties ?? {}
  const afterProps = snapshot.after?.properties ?? {}
  // Single pass over the union of keys; encodedEqual rejects only when
  // the encoded JSON differs.
  const seenNames = new Set<string>()
  for (const name of Object.keys(beforeProps)) {
    seenNames.add(name)
    if (!encodedEqual(beforeProps[name], afterProps[name])) {
      emitPropertyChannel(emit, emittedProps, workspaceId, name)
      if (name === ALIAS_PROPERTY_NAME) {
        emitAliasesOnce(workspaceId)
        emitLabel(workspaceId)
      }
    }
  }
  for (const name of Object.keys(afterProps)) {
    if (seenNames.has(name)) continue
    if (!encodedEqual(beforeProps[name], afterProps[name])) {
      emitPropertyChannel(emit, emittedProps, workspaceId, name)
      if (name === ALIAS_PROPERTY_NAME) {
        emitAliasesOnce(workspaceId)
        emitLabel(workspaceId)
      }
    }
  }

  // Content diff. ChangeSnapshotSide carries content as an optional
  // top-level field (added alongside this rule). undefined-on-both-sides
  // (rule-test scaffolding without a content key) is treated as "no
  // change" — we only fire when the values actually differ.
  if ((snapshot.before?.content ?? '') !== (snapshot.after?.content ?? '')) {
    emitContentOnce(workspaceId)
    emitLabel(workspaceId)
  }

  const beforeRefs = snapshot.before?.references ?? []
  const afterRefs = snapshot.after?.references ?? []
  if (beforeRefs.length > 0 || afterRefs.length > 0) {
    const beforeMap = new Map<string, { id: string; sourceField?: string }>()
    for (const r of beforeRefs) beforeMap.set(refKey(r), r)
    const afterMap = new Map<string, { id: string; sourceField?: string }>()
    for (const r of afterRefs) afterMap.set(refKey(r), r)
    for (const [k, r] of beforeMap) {
      if (!afterMap.has(k)) {
        emitReferenceChannels(
          emit,
          emittedRefTargets,
          emittedRefFields,
          workspaceId,
          r.id,
          r.sourceField,
        )
      }
    }
    for (const [k, r] of afterMap) {
      if (!beforeMap.has(k)) {
        emitReferenceChannels(
          emit,
          emittedRefTargets,
          emittedRefFields,
          workspaceId,
          r.id,
          r.sourceField,
        )
      }
    }
  }
  if (referenceSetChanged(beforeRefs, afterRefs)) {
    emitRefsOf(workspaceId)
  }
}

export const kernelInvalidationRule: InvalidationRule = {
  id: 'core.kernelInvalidation',
  collectFromSnapshots: (snapshots, emit) => {
    for (const [id, snapshot] of snapshots) {
      emitKernelInvalidations(snapshot, emit, id)
    }
  },
}
