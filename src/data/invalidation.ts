export type PluginInvalidationKeys = ReadonlySet<string> | readonly string[]
export type PluginInvalidationMap = ReadonlyMap<string, PluginInvalidationKeys>

export interface ChangeSnapshotSide {
  id?: string
  parentId: string | null
  createdAt?: number
  updatedAt?: number
  userUpdatedAt?: number
  orderKey?: string
  workspaceId: string
  deleted?: boolean
  /** LOCAL derived recognition column. Type-level only — runtime values are
   *  full `BlockData` snapshots; this is the slim view rules see. */
  referenceTargetId?: string | null
  /** LOCAL derived recognition column. Type-level only — runtime values are
   *  full `BlockData` snapshots; this is the slim view rules see. */
  isFieldForm?: boolean
  /** Block content. Surfaced here for the kernel `content` invalidation
   *  channel — fires when content actually changes, so substring-search
   *  / recent-blocks queries don't invalidate on UiState property
   *  writes. Type-level only: runtime values are full `BlockData`
   *  snapshots that already carry `content`. */
  content?: string
  references?: ReadonlyArray<{ id: string; sourceField?: string }>
  /** Encoded property bag — same shape as `BlockData.properties`. Surfaced
   *  here so invalidation rules can diff per-property values without
   *  importing `BlockData`. The runtime values are full `BlockData`
   *  snapshots (`SnapshotEntry`); this type is the slim view rules see. */
  properties?: Readonly<Record<string, unknown>>
}

export interface ChangeSnapshot {
  before: ChangeSnapshotSide | null
  after: ChangeSnapshotSide | null
}

export type PluginInvalidationEmit = (channel: string, key: string) => void

/** Where a batch of snapshots came from.
 *  - `'tx'`: one local write transaction. A row it creates (`before === null`)
 *    has no children outside this batch: the tx engine refuses a row under a
 *    missing parent, and local writes never hard-delete.
 *    Accepted gap: undo/redo re-inserting a row a sync hard-delete removed.
 *  - `'sync'`: rows applied from the sync stream; a drain window can apply a
 *    child before its parent. */
export type ChangeOrigin = 'tx' | 'sync'

export interface InvalidationRule {
  id: string
  collectFromSnapshots?: (
    snapshots: ReadonlyMap<string, ChangeSnapshot>,
    emit: PluginInvalidationEmit,
    origin: ChangeOrigin,
  ) => void
}

export type MutablePluginInvalidationMap = Map<string, Set<string>>

export const emitPluginInvalidation = (
  out: MutablePluginInvalidationMap,
  channel: string,
  key: string,
): void => {
  if (!channel || !key) return
  let keys = out.get(channel)
  if (!keys) {
    keys = new Set()
    out.set(channel, keys)
  }
  keys.add(key)
}

export const createPluginInvalidationEmitter = (
  out: MutablePluginInvalidationMap,
): PluginInvalidationEmit =>
  (channel, key) => emitPluginInvalidation(out, channel, key)

export const collectPluginInvalidationsFromSnapshots = (
  rules: readonly InvalidationRule[],
  snapshots: ReadonlyMap<string, ChangeSnapshot>,
  origin: ChangeOrigin,
): PluginInvalidationMap | undefined => {
  if (rules.length === 0 || snapshots.size === 0) return undefined
  const out: MutablePluginInvalidationMap = new Map()
  const emit = createPluginInvalidationEmitter(out)
  // Isolate each plugin rule: this loop runs inside the sync observer's drain
  // window BEFORE the watermark DELETE, so a throw would skip the watermark
  // advance, the retry would skip-stale the now-equal stamp, and the handle
  // would never re-fire (issue #191). Over-firing an invalidation is a
  // harmless re-read; under-firing is the bug — so keep whatever the rule
  // emitted before it threw, drop the rest, and log loudly.
  for (const rule of rules) {
    try {
      rule.collectFromSnapshots?.(snapshots, emit, origin)
    } catch (err) {
      console.warn(
        `[invalidation] rule "${rule.id}" threw; keeping its emissions so far, dropping the rest`,
        err,
      )
    }
  }
  return out.size > 0 ? out : undefined
}

export const pluginInvalidationSize = (
  pluginInvalidations: PluginInvalidationMap | undefined,
): number => {
  if (!pluginInvalidations) return 0
  let total = 0
  for (const keys of pluginInvalidations.values()) {
    total += 'size' in keys ? keys.size : keys.length
  }
  return total
}

// ──── Kernel invalidation channels + dependency keys ────
//
// The channel ids the kernel emits on after tx commits / sync-applied
// row events, plus the key builders that format each channel's
// dependency key. Plugin queries declare `{kind:'plugin', channel, key}`
// deps against these (e.g. backlinks depends on
// TYPED_BLOCKS_STRUCTURE_CHANNEL + typedBlocksStructureKey). The kernel's
// own emit rules live in `internals/kernelInvalidation.ts` and
// `internals/paneInteractionInvalidation.ts`.

export const TYPED_BLOCKS_LIVE_CHANNEL = 'typedBlocks.live'
export const TYPED_BLOCKS_TIMESTAMP_CHANNEL = 'typedBlocks.timestamp'
export const TYPED_BLOCKS_TYPE_CHANNEL = 'typedBlocks.type'
export const TYPED_BLOCKS_PROPERTY_CHANNEL = 'typedBlocks.property'
export const TYPED_BLOCKS_REFERENCE_CHANNEL = 'typedBlocks.reference'
export const TYPED_BLOCKS_REFERENCE_FIELD_CHANNEL = 'typedBlocks.referenceField'
export const TYPED_BLOCKS_MOVES_CHANNEL = 'typedBlocks.moves'
export const TYPED_BLOCKS_PROPERTY_ROWS_CHANNEL = 'typedBlocks.propertyRows'
export const TYPED_BLOCKS_STRUCTURE_CHANNEL = 'typedBlocks.structure'
export const TYPED_BLOCKS_REFS_OF_CHANNEL = 'typedBlocks.refsOf'
export const TYPED_BLOCKS_LABEL_CHANNEL = 'typedBlocks.label'
export const KERNEL_ALIASES_CHANNEL = 'kernel.aliases'
export const KERNEL_CONTENT_CHANNEL = 'kernel.content'
/** Keyed by block id: the row changed in anything but its pane-interaction
 *  properties (`isPaneInteractionOnlyChange`). */
export const KERNEL_ROW_BEYOND_PANE_INTERACTION_CHANNEL = 'kernel.rowBeyondPaneInteraction'
/** Fired by the Repo, not by a rule, when the active property registry
 *  changes which field ids it recognizes as definitions — the state a
 *  visible-children query binds through `RecognitionParams`. It is the
 *  registry's answer, which moves after the write that caused it, so no
 *  snapshot rule can see it. One key: there is one active registry. */
export const KERNEL_FIELD_RECOGNITION_CHANNEL = 'kernel.fieldRecognition'
export const KERNEL_FIELD_RECOGNITION_KEY = 'active-registry'
/** Same channel, the outline-skip half: fired when the active registry changes
 *  which definitions the outline's default view skips — what that child
 *  view binds. */
export const KERNEL_FIELD_OUTLINE_SKIP_KEY = 'active-registry-outline-skips'

/** Query inputs supplied by the active or retained registry, outside row-change notifications. */
export const QUERY_SCHEMA_CHANNEL = 'kernel.querySchema'
export const QUERY_VIRTUAL_FIELDS_KEY = 'virtual-fields'
export const QUERY_PROPERTY_SCHEMAS_KEY = 'properties'

const SEP = '\u0000'

export const typedBlocksLiveKey = (workspaceId: string): string => workspaceId
export const typedBlocksTimestampKey = (workspaceId: string, field: 'created' | 'updated'): string =>
  `${workspaceId}${SEP}${field}`
export const typedBlocksTypeKey = (workspaceId: string, type: string): string =>
  `${workspaceId}${SEP}${type}`
export const typedBlocksPropertyKey = (workspaceId: string, name: string): string =>
  `${workspaceId}${SEP}${name}`
export const typedBlocksReferenceKey = (workspaceId: string, targetId: string): string =>
  `${workspaceId}${SEP}${targetId}`
export const typedBlocksReferenceFieldKey = (
  workspaceId: string,
  targetId: string,
  sourceField: string,
): string => `${workspaceId}${SEP}${targetId}${SEP}${sourceField}`
export const typedBlocksStructureKey = (workspaceId: string, blockId: string): string =>
  `${workspaceId}${SEP}${blockId}`
export const typedBlocksRefsOfKey = (workspaceId: string, blockId: string): string =>
  `${workspaceId}${SEP}${blockId}`
export const typedBlocksLabelKey = (workspaceId: string, blockId: string): string =>
  `${workspaceId}${SEP}${blockId}`

export const kernelAliasesKey = (workspaceId: string): string => workspaceId
export const kernelContentKey = (workspaceId: string): string => workspaceId
