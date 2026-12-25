/**
 * Kernel + UI-state property handles. Each export is a code-owned seed
 * declaration whose codec is built through its ValuePreset core; the same
 * object remains the typed, workspace-agnostic handle passed to block.get/set.
 * Per-definition editor overrides for the rare property that needs one live
 * separately under `propertyEditorOverridesFacet` during the B3 cutover.
 */
import type { Block } from './block'
import type { BlockData, ChangedRow } from '@/data/api'
import {ChangeScope, type PropertySchema} from '@/data/api'
import {
  seedProperty,
  type AnyPropertySeedDeclaration,
  type PropertySeedDeclaration,
} from './propertySeeds'
import { flushPendingEditorContent } from './pendingEditorContent'
import { dropLiveEditorCaret } from './openEditorState'
import { decodeRowProperty, safeDecodeRowProperty } from './rowProperty'
import { outlineRenderScopeId, panelRenderScopeId } from '@/utils/renderScope'
import { propertyDisplayDefaultProp, propertyDisplayProp } from './propertyDisplayMode'

// ──── UI-state schemas (changeScope: UiState or UiEphemeral) ────

export const showPropertiesProp = seedProperty({
  seedKey: 'system:kernel-data/property/show-properties',
  revision: 1,
  name: 'system:showProperties',
  preset: 'boolean',
  changeScope: ChangeScope.UiState,
  hidden: true,
})

export const isEditingProp = seedProperty({
  seedKey: 'system:kernel-data/property/is-editing',
  revision: 1,
  name: 'isEditing',
  preset: 'boolean',
  changeScope: ChangeScope.UiEphemeral,
  hidden: true,
})

export const topLevelBlockIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/top-level-block-id',
  revision: 1,
  name: 'topLevelBlockId',
  preset: 'optional-string',
  changeScope: ChangeScope.UiState,
  hidden: true,
})

export interface FocusedBlockLocation {
  blockId: string
  renderScopeId: string
}

// Focus is persisted as a rendered location. Retired legacy `focusedBlockId`
// keys are ignored so stale state cannot compete with this scoped value.
export const focusedBlockLocationProp = seedProperty<FocusedBlockLocation | undefined>({
  seedKey: 'system:kernel-data/property/focused-block-location',
  revision: 1,
  name: 'focusedBlockLocation',
  preset: 'optional-json',
  changeScope: ChangeScope.UiEphemeral,
  hidden: true,
})

export const activePanelIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/active-panel-id',
  revision: 1,
  name: 'activePanelId',
  preset: 'optional-string',
  changeScope: ChangeScope.UiState,
})

export const scrollTopProp = seedProperty({
  seedKey: 'system:kernel-data/property/scroll-top',
  revision: 1,
  name: 'scrollTop',
  preset: 'optional-number',
  changeScope: ChangeScope.UiEphemeral,
})

/** Per-panel view mode, persisted on the panel row. The layout URL
 *  grammar's `view=<value>` slot-context key (`src/utils/routing.ts`)
 *  maps to this prop. Absent = the default outline view. The value is
 *  opaque to the kernel; renderers interpret it. */
export const panelViewModeProp = seedProperty({
  seedKey: 'system:kernel-data/property/panel-view-mode',
  revision: 1,
  name: 'panelViewMode',
  preset: 'optional-string',
  changeScope: ChangeScope.UiState,
})

/** Per-panel maximize flag, persisted on the panel row. The layout URL
 *  grammar's valueless `max` slot-context key (`src/utils/routing.ts`) maps
 *  to this prop. A maximized visible leaf renders ALONE on desktop; siblings
 *  are untouched in the substrate, so un-maximizing restores the exact
 *  arrangement.
 *
 *  At most one maximized leaf per layout session. Every GESTURE that sets the
 *  flag makes this true by clearing the others in the same pass —
 *  `togglePanelMaximized` directly, the video-notes enter via
 *  `prepareExclusiveMaximize` — and opening a pane clears it outright
 *  (`clearMaximizedPanelsInTx`). It is enforced, not assumed: `LayoutRenderer`
 *  ignores the flag entirely on a narrow viewport, so "the maximized pane
 *  renders alone" is NOT a premise you may reason from — a window under 768px
 *  leaves every pane reachable with flags able to accumulate.
 *
 *  Inbound reconcile is the one deliberate exception: it writes whatever the
 *  hash says, so a hand-crafted multi-`max` URL round-trips instead of being
 *  silently rewritten. `LayoutRenderer` tolerates that by rendering the FIRST
 *  maximized row, and the next toggle repairs it.
 *
 *  A ROW prop, not a layout-session pointer like `activePanelIdProp`: the
 *  flag dies with its row, so nothing needs the remap-on-delete machinery
 *  (`activePanelIdAfterReconcile`, `nextActivePanelAfterClose`) that the
 *  session-level pointer needs. */
export const panelMaximizedProp = seedProperty({
  seedKey: 'system:kernel-data/property/panel-maximized',
  revision: 1,
  name: 'panelMaximized',
  preset: 'boolean',
  changeScope: ChangeScope.UiState,
})

/** Absent ≡ false (the prop's own `defaultValue`), so no pane needs the
 *  property materialized to be un-maximized.
 *
 *  `safeDecodeRowProperty`, not the strict twin: this is arrangement chrome.
 *  It is read inside `layoutSlotsFromRows`, which every projection pass runs,
 *  and on the video-notes enter/close path. A malformed value arriving from
 *  sync or a raw bridge write should cost that pane its flag, not throw the
 *  whole layout projection or wedge a gesture.
 *
 *  Lives HERE, beside the property and `normalizeViewMode`, rather than in
 *  `panelLayoutProjection` where it started: `panelHistory` needs the same
 *  interpretation and sits BELOW that module, so the import would cycle. Two
 *  decodes of one flag is how the strict/lenient split got in — the gesture
 *  path threw on a value the renderer was quietly degrading. */
export const isPanelRowMaximized = (row: Pick<BlockData, 'properties'>): boolean =>
  safeDecodeRowProperty(row, panelMaximizedProp)

/** A layout column's share of the layout's width, as a grid `fr` weight, on
 *  a PANEL row, never a stack's: a stack's column takes it from its panels
 *  (`columnWeightHolder`), so the width outlives stack rows being made and
 *  rebuilt around them. Absent ≡ 1, an equal share. Not in the layout URL:
 *  the URL says what is open, and this is how it is arranged on this
 *  device. */
export const layoutColumnWeightProp = seedProperty({
  seedKey: 'system:kernel-data/property/layout-column-weight',
  revision: 1,
  name: 'layoutColumnWeight',
  preset: 'optional-number',
  changeScope: ChangeScope.UiState,
})

/** The stored weight, or undefined for none. Lenient, like
 *  `isPanelRowMaximized`: a malformed weight costs the column its width, not
 *  the layout its render. */
export const layoutColumnWeight = (row: Pick<BlockData, 'properties'>): number | undefined => {
  const weight = safeDecodeRowProperty(row, layoutColumnWeightProp)
  return weight !== undefined && Number.isFinite(weight) && weight > 0 ? weight : undefined
}

/** '' ≡ absent, canonically: the URL grammar drops an empty `view=` value,
 *  so every reader/writer of a panel view mode folds '' to undefined through
 *  this ONE helper — a stray empty-string write must never make two
 *  otherwise-identical layouts compare unequal. (routing.ts keeps its own
 *  local folds: it must not import the data layer.) */
export const normalizeViewMode = (value: string | undefined): string | undefined =>
  value || undefined

/** The view mode stored on a panel row. Lenient, like `isPanelRowMaximized`:
 *  a malformed one costs the pane its mode, not its render or its navigation. */
export const panelRowViewMode = (row: Pick<BlockData, 'properties'> | null | undefined): string | undefined =>
  row ? normalizeViewMode(safeDecodeRowProperty(row, panelViewModeProp)) : undefined

/** Editor-selection state for the active block. Object-typed; the
 *  `unsafeIdentity` codec is appropriate because the shape is engine-
 *  controlled and not exposed for plugin extension. The optional
 *  `line` / `x` / `y` fields are placement hints used by CodeMirror's
 *  cursor-restoration helpers — start/end are the linear offsets,
 *  x/y are pixel coordinates for visual restoration after a wrap. */
export interface EditorSelectionState {
  blockId: string
  start?: number
  end?: number
  line?: 'first' | 'last'
  x?: number
  y?: number
}

export const editorSelection = seedProperty<EditorSelectionState | undefined>({
  seedKey: 'system:kernel-data/property/editor-selection',
  revision: 1,
  name: 'editorSelection',
  preset: 'optional-json',
  changeScope: ChangeScope.UiEphemeral,
  hidden: true,
})

/** Neither read nor written: `requestEditorFocus` is an in-memory signal.
 *  Declared because panel rows hold values under this name, and a seed's
 *  identity is frozen. */
export const editorFocusRequestProp = seedProperty({
  seedKey: 'system:kernel-data/property/editor-focus-request',
  revision: 1,
  name: 'editorFocusRequest',
  preset: 'number',
  changeScope: ChangeScope.UiEphemeral,
  hidden: true,
})

export interface BlockSelectionState {
  selectedBlockIds: string[]
  anchorBlockId: string | null
}

export const selectionStateProp = seedProperty<BlockSelectionState>({
  seedKey: 'system:kernel-data/property/block-selection-state',
  revision: 1,
  name: 'blockSelectionState',
  preset: 'json',
  defaultValue: {selectedBlockIds: [], anchorBlockId: null},
  changeScope: ChangeScope.UiEphemeral,
  hidden: true,
})

/** The selection stored on a UI-state row, or none when it has the wrong shape:
 *  the property's codec passes any JSON, and every block drawn on the surface
 *  reads this. */
export const selectionStateOf = (row: Pick<BlockData, 'properties'> | null | undefined): BlockSelectionState => {
  const stored = row && safeDecodeRowProperty(row, selectionStateProp)
  return stored && Array.isArray(stored.selectedBlockIds) ? stored : selectionStateProp.defaultValue
}

// ──── Block-content schemas (changeScope: BlockDefault) ────

export const isCollapsedProp = seedProperty({
  seedKey: 'system:kernel-data/property/system:collapsed',
  revision: 1,
  name: 'system:collapsed',
  preset: 'boolean',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

/** Deliberately NOT a `refList`, though the value children are now N siblings
 *  either way: a seeded type's token is a short string that must resolve with
 *  no backing block, so a ref codec would point every membership at a block
 *  that does not exist. `mergeTypeMembershipProcessor`'s header has the second
 *  reason and what covers merge retargeting instead. */
export const typesProp = seedProperty({
  seedKey: 'system:kernel-data/property/types',
  revision: 1,
  name: 'types',
  preset: 'string-list',
  changeScope: ChangeScope.BlockDefault,
  hideInOutline: true,
})

export const rendererProp = seedProperty({
  seedKey: 'system:kernel-data/property/renderer',
  revision: 1,
  name: 'renderer',
  preset: 'optional-string',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const rendererNameProp = seedProperty({
  seedKey: 'system:kernel-data/property/renderer-name',
  revision: 1,
  name: 'rendererName',
  preset: 'optional-string',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const createdAtProp = seedProperty({
  seedKey: 'system:kernel-data/property/created-at',
  revision: 1,
  name: 'createdAt',
  preset: 'optional-number',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const sourceBlockIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/source-block-id',
  revision: 1,
  name: 'sourceBlockId',
  preset: 'optional-string',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

// ──── extension block fields ────

/** Human-readable extension name. Kept on the block instead of inside
 *  executable extension code so disabled extensions can still be
 *  described in settings without compiling them. */
export const extensionNameProp = seedProperty({
  seedKey: 'system:kernel-data/property/extension-name',
  revision: 1,
  name: 'extension:name',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Optional extension description displayed in the settings surface. */
export const extensionDescriptionProp = seedProperty({
  seedKey: 'system:kernel-data/property/extension-description',
  revision: 1,
  name: 'extension:description',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

// ──── property-schema kernel type fields (user-defined-properties §4) ────

/** User-supplied property name on a `'property-schema'` block. */
export const propertyNameProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-name',
  revision: 1,
  name: 'property-schema:name',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Preset id on a `'property-schema'` block — matches a registered
 *  `ValuePreset.id` (and the codec's `type` for codecs built by that
 *  preset). */
export const presetIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-preset',
  revision: 1,
  name: 'property-schema:preset',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Preset-specific config JSON. Stored as opaque JSON via the
 *  `unsafeIdentity` codec; validation happens in the preset's
 *  `configCodec.decode` at registration time. */
export const presetConfigProp = seedProperty<Record<string, unknown>>({
  seedKey: 'system:kernel-data/property/property-schema-config',
  revision: 1,
  name: 'property-schema:config',
  preset: 'json',
  defaultValue: {},
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

/** Durable write semantics for a definition. Existing user schemas omit this
 * field and retain BlockDefault behavior. */
export const propertyChangeScopeProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-change-scope',
  revision: 1,
  name: 'property-schema:change-scope',
  preset: 'strict-enum',
  config: {options: [
    {value: ChangeScope.BlockDefault, label: 'Block default'},
    // A UI-state scope also keeps the property's rows out of search (clientSchema.ts).
    {value: ChangeScope.UiState, label: 'UI state'},
    {value: ChangeScope.UiEphemeral, label: 'UI state, no history'},
    {value: ChangeScope.UserPrefs, label: 'User preferences'},
    {value: ChangeScope.Automation, label: 'Automation'},
    {value: ChangeScope.References, label: 'References'},
  ]},
  defaultValue: ChangeScope.BlockDefault,
  changeScope: ChangeScope.BlockDefault,
})

/** Optional per-definition default, stored through the definition's own
 * built codec. Absence means the preset default; null can be a real encoded
 * absence value and is therefore distinct from an omitted key. */
export const propertyDefaultProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-default',
  revision: 1,
  name: 'property-schema:default',
  // Raw encoded value, deliberately NOT optionalIdentity: encoded null is a
  // meaningful explicit default for optional codecs and must remain distinct
  // from the property key being absent.
  preset: 'raw-json',
  changeScope: ChangeScope.BlockDefault,
})

/** Hide the property from ordinary property-panel presentation. */
export const propertyHiddenProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-hidden',
  revision: 1,
  name: 'property-schema:hidden',
  preset: 'boolean',
  changeScope: ChangeScope.BlockDefault,
})

/** Keep this property's rows out of the outline's default property display —
 *  because something else on the block already shows the value (a type chip,
 *  a page title, a todo checkbox), or because the rows are just clutter there.
 *  Unlike `hidden`, nothing else reads it: show-all, the panel, the pickers and
 *  agent views still show the property. Absent means false. */
export const propertyHideInOutlineProp = seedProperty({
  seedKey: 'system:kernel-data/property/property-schema-hide-in-outline',
  revision: 1,
  name: 'property-schema:hide-in-outline',
  preset: 'boolean',
  changeScope: ChangeScope.BlockDefault,
})

/** Stable code provenance shared by property and future type seeds. */
export const seedKeyProp = seedProperty({
  seedKey: 'system:kernel-data/property/seed-key',
  revision: 1,
  name: 'seed:key',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Monotonic code-owned seed payload revision. Background materialization
 * reads this for diagnostics only; upgrades remain an operator action. */
export const seedRevisionProp = seedProperty({
  seedKey: 'system:kernel-data/property/seed-revision',
  revision: 1,
  name: 'seed:revision',
  preset: 'number',
  changeScope: ChangeScope.BlockDefault,
})

// ──── block-type kernel fields (user-defined-types Phase 1) ────

/** Human-readable label on a `'block-type'` block. Shown in the type
 *  picker and as the section header in the property panel. */
export const blockTypeLabelProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-label',
  revision: 1,
  name: 'block-type:label',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Optional free-form description on a `'block-type'` block. */
export const blockTypeDescriptionProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-description',
  revision: 1,
  name: 'block-type:description',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** RefList over `'property-schema'` blocks. UserTypesService resolves
 *  each ref to the merged property-schema map (via
 *  `UserSchemasService.getSchemaForBlockId`) to build the lifted
 *  property list on the resulting TypeContribution. */
export const blockTypePropertiesProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-properties',
  revision: 1,
  name: 'block-type:properties',
  preset: 'refList',
  config: {targetTypes: ['property-schema']},
  changeScope: ChangeScope.BlockDefault,
})

/** Don't render this type's chip on blocks (the supertags `#type`
 *  row). Display-only — the type stays taggable and visible in
 *  pickers/panel. Lifted onto `TypeContribution.hideFromBlockDisplay`. */
export const blockTypeHideFromBlockDisplayProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-hide-from-block-display',
  revision: 1,
  name: 'block-type:hide-from-block-display',
  preset: 'boolean',
  changeScope: ChangeScope.BlockDefault,
})

/** CSS color for this type's tag chip (any `color`-property value:
 *  `#e11d48`, `tomato`, `hsl(…)`, …). Empty = default chip styling.
 *  Lifted onto `TypeContribution.color`. */
export const blockTypeColorProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-color',
  revision: 1,
  name: 'block-type:color',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** The stable type id written into `typesProp` — the string membership token
 *  for this type. Absent (or equal to the block's own id) → the block id,
 *  preserving the block-id = type-id rule for user-defined types. Seeded
 *  kernel/plugin types set it to their constant (`'page'`, `'todo'`, …). A value
 *  DIFFERING from the block's own id is honored only when the row passes the
 *  deterministic seeded-id check (`seededDefinitionKey`); on any other block
 *  the claim is ignored and the type projects under its block id
 *  (schema-unification §9 type-id claim rule). */
export const blockTypeTypeIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-type-id',
  revision: 1,
  name: 'block-type:type-id',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Never offer this type in the `#` autocomplete (nor prefer it on a label
 *  collision); makes the on-block chip read-only. The on-block form of
 *  `TypeContribution.hideFromCompletion`, until now code-only (blockType.ts). */
export const blockTypeHideFromCompletionProp = seedProperty({
  seedKey: 'system:kernel-data/property/block-type-hide-from-completion',
  revision: 1,
  name: 'block-type:hide-from-completion',
  preset: 'boolean',
  changeScope: ChangeScope.BlockDefault,
})

// ──── user page kernel fields ────

/** Opaque user id (the value stored in `created_by` / `updated_by`) on a
 *  `'user'` user-page block. Gives the page a structured, queryable link
 *  between the id and the display name (the block's content) alongside
 *  the human-friendly alias — so attribution surfaces can resolve either
 *  direction without parsing aliases. */
export const userIdProp = seedProperty({
  seedKey: 'system:kernel-data/property/user-id',
  revision: 1,
  name: 'user:id',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
})

/** Fields of a `per-graph` backfill claim (see
 *  `internals/graphBackfillClaim.ts`). Declared as seeds rather than written
 *  as raw keys because an unregistered key is exactly what property
 *  migration skips silently — a migration's own bookkeeping must not be the
 *  thing a migration cannot carry. Hidden: this is machinery, not content. */
export const migrationClaimantProp = seedProperty({
  seedKey: 'system:kernel-data/property/migration-claimant',
  revision: 1,
  name: 'migration:claimant',
  preset: 'string',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const migrationClaimedAtProp = seedProperty({
  seedKey: 'system:kernel-data/property/migration-claimed-at',
  revision: 1,
  name: 'migration:claimed-at',
  preset: 'number',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

export const migrationCompletedAtProp = seedProperty({
  seedKey: 'system:kernel-data/property/migration-completed-at',
  revision: 1,
  name: 'migration:completed-at',
  preset: 'optional-number',
  changeScope: ChangeScope.BlockDefault,
  hidden: true,
})

/** Alias list stored on alias-target / daily-note blocks (§7). The
 *  encoded shape in `properties_json` is `string[]`; the codec is the
 *  list-of-strings combinator.
 *
 *  This is the schema `parseReferences` writes when a tx inserts a
 *  target block (e.g. `[[Inbox]]` produces a target with
 *  `aliases: ['Inbox']`), and the same schema alias-lookup queries
 *  consult to resolve `[[alias]]` to a target id. */
// The shared string-list core exposes readonly values, while its decoder
// returns a fresh mutable array. Preserve aliasesProp's historical string[]
// handle contract without widening the public seedProperty overloads.
export const aliasesProp = seedProperty({
  seedKey: 'system:kernel-data/property/alias',
  revision: 1,
  name: 'alias',
  preset: 'string-list',
  changeScope: ChangeScope.BlockDefault,
  hideInOutline: true,
}) as PropertySeedDeclaration<string[]>

// ──── Helpers ────

/** The block's `types` list; a malformed one THROWS. For code that rewrites the
 *  list, or whose write depends on it, where reading a malformed list as empty
 *  would replace it. */
export const getBlockTypes = (data: Pick<BlockData, 'properties'>): readonly string[] =>
  decodeRowProperty(data, typesProp)

/** Whether the block carries the type. A malformed `types` list carries none:
 *  this runs for every row that is booted from or rendered, where a throw takes
 *  down whatever holds the row. */
export const hasBlockType = (
  data: Pick<BlockData, 'properties'>,
  typeId: string,
): boolean => safeDecodeRowProperty(data, typesProp).includes(typeId)

/** The block's `alias` list, tolerant of an absent / malformed value
 *  (treated as none). Shared by every reader that only needs "which
 *  aliases does this row claim" — the alias-sync processor, the
 *  block-type typeify processor, the type-editor seed. */
export const getAliases = (data: Pick<BlockData, 'properties'>): readonly string[] =>
  safeDecodeRowProperty(data, aliasesProp)

/** Type-membership delta helpers for same-tx processors that watch the
 *  `properties` field. `row.before` is null on insert; `row.after` is
 *  null on hard-delete — both are null-safe here, returning the
 *  appropriate one-sided diff. Order in the returned array matches
 *  `typesProp.codec.decode` order on whichever side is non-null.
 *  A malformed `types` cell reads as no types: processors watching
 *  `properties` call these on every property write, and a throw would refuse
 *  an unrelated edit to that block. */
export const addedTypes = (row: ChangedRow): readonly string[] => {
  const before = new Set(row.before ? safeDecodeRowProperty(row.before, typesProp) : [])
  const after = row.after ? safeDecodeRowProperty(row.after, typesProp) : []
  return after.filter(t => !before.has(t))
}

export const removedTypes = (row: ChangedRow): readonly string[] => {
  const before = row.before ? safeDecodeRowProperty(row.before, typesProp) : []
  const after = new Set(row.after ? safeDecodeRowProperty(row.after, typesProp) : [])
  return before.filter(t => !after.has(t))
}

/** Raw membership writer for BlockData construction paths that do not
 *  have a Repo/Tx available. Does not run setup or materialise
 *  addType initial values. */
export const addBlockTypeToProperties = (
  properties: Record<string, unknown>,
  typeId: string,
): Record<string, unknown> => {
  const current = getBlockTypes({properties})
  if (current.includes(typeId)) return properties
  return {
    ...properties,
    [typesProp.name]: typesProp.codec.encode([...current, typeId]),
  }
}

/** Raw membership writer that REPLACES the whole list, for callers holding a
 *  properties bag and no Repo (the merge membership retarget). Unlike
 *  `TypeTagger.setBlockTypes` it neither validates the tokens against the type
 *  registry nor seeds a type's initial values — deliberately: a retarget moves
 *  an EXISTING tag onto a merge survivor whose definition the post-commit
 *  registry rebuild has not published yet, so registry validation would reject
 *  the very write that keeps membership alive, and initial-value seeding would
 *  invent user data during a repair. */
export const setBlockTypesInProperties = (
  properties: Record<string, unknown>,
  typeIds: readonly string[],
): Record<string, unknown> => ({
  ...properties,
  [typesProp.name]: typesProp.codec.encode([...typeIds]),
})

/** Set the editing flag on the UI-state block. Refuses to enter edit
 *  mode in a read-only repo (workspace viewer) — the wrappers also
 *  short-circuit, but this gate keeps any new caller honest. */
export const setIsEditing = (uiStateBlock: Block, editing: boolean): void => {
  if (editing && uiStateBlock.repo.isReadOnly) return
  flushPendingEditorContent()
  void uiStateBlock.set(isEditingProp, editing)
}

const decodeFocusedBlockLocation = (raw: unknown): FocusedBlockLocation | undefined => {
  if (typeof raw !== 'object' || raw === null) return undefined
  const maybe = raw as Record<string, unknown>
  return typeof maybe.blockId === 'string' && typeof maybe.renderScopeId === 'string'
    ? {blockId: maybe.blockId, renderScopeId: maybe.renderScopeId}
    : undefined
}

export const focusedBlockLocationFromProperties = (
  properties: Record<string, unknown> | undefined,
): FocusedBlockLocation | undefined => {
  if (!properties) return undefined
  return decodeFocusedBlockLocation(properties[focusedBlockLocationProp.name])
}

export const peekFocusedBlockLocation = (uiStateBlock: Block): FocusedBlockLocation | undefined =>
  focusedBlockLocationFromProperties(uiStateBlock.peek()?.properties)

const isLocationOfBlock = (
  location: FocusedBlockLocation | undefined,
  blockId: string,
  renderScopeId?: string,
): boolean => {
  if (!location || location.blockId !== blockId) return false
  return renderScopeId ? location.renderScopeId === renderScopeId : true
}

export const isFocusedBlock = (
  uiStateBlock: Block,
  blockId: string,
  renderScopeId?: string,
): boolean => isLocationOfBlock(peekFocusedBlockLocation(uiStateBlock), blockId, renderScopeId)

/** Whether `blockId` (in `renderScopeId`, when given) is the block being
 *  text-edited — focused, with edit mode on. */
export const isEditingBlock = (
  uiStateBlock: Block,
  blockId: string,
  renderScopeId?: string,
): boolean =>
  isFocusedBlock(uiStateBlock, blockId, renderScopeId) &&
  Boolean(uiStateBlock.peekProperty(isEditingProp))

export const sameFocusedBlockLocation = (
  a: FocusedBlockLocation | undefined,
  b: FocusedBlockLocation | undefined,
): boolean =>
  Boolean(a && b && a.blockId === b.blockId && a.renderScopeId === b.renderScopeId)

const isEditingFromProperties = (
  properties: Record<string, unknown> | undefined,
): boolean => safeDecodeRowProperty({properties: properties ?? {}}, isEditingProp)

/** Default render scope for a location on `uiStateBlock`'s surface when the
 *  caller didn't thread the rendered scope through. Panel rows are the only
 *  ui-state blocks carrying `topLevelBlockIdProp` (written exclusively by
 *  `writePanelContent` / `createPanelRowInTx`), so its presence identifies a
 *  panel — those get the per-pane scope; non-panel ui-state falls back to
 *  the plain outline scope of `blockId`. Keeps every focus WRITE in the same
 *  scope namespace the surface RENDERS under (scope ids are compared for the
 *  focus highlight, edit-mode gating, and DOM location matching). Assumes
 *  the ui-state block is loaded (`peekProperty` is a sync cache read). */
export const uiStateRenderScopeId = (uiStateBlock: Block, blockId: string): string => {
  const topLevelBlockId = uiStateBlock.peekProperty(topLevelBlockIdProp)
  return topLevelBlockId !== undefined
    ? panelRenderScopeId(uiStateBlock.id, topLevelBlockId)
    : outlineRenderScopeId(blockId)
}

interface FocusRequest {
  location: FocusedBlockLocation
  targetEdit: boolean
  selection?: Omit<EditorSelectionState, 'blockId'>
}

type FocusRequests = [FocusRequest, ...FocusRequest[]]

interface FocusState {
  location: FocusedBlockLocation | undefined
  editing: boolean
  selection: EditorSelectionState | undefined
}

type FocusedState = FocusState & {location: FocusedBlockLocation}

const applyFocusRequest = (state: FocusState, request: FocusRequest): FocusedState => ({
  location: request.location,
  // A normal-mode refocus of the location already editing keeps edit mode.
  editing: request.targetEdit || (sameFocusedBlockLocation(state.location, request.location) && state.editing),
  selection: request.selection ? {...request.selection, blockId: request.location.blockId} : state.selection,
})

/** The state writing the requests one tx each, in order, would leave behind. */
const foldFocusRequests = (start: FocusState, [first, ...rest]: FocusRequests): FocusedState =>
  rest.reduce(applyFocusRequest, applyFocusRequest(start, first))


interface QueuedFocusWrite {
  requests: FocusRequests
  committed: Promise<void>
  /** `repo.writesRequested` just after this write's tx was requested. */
  requestedAt: number
}

/** Per repo, per ui-state block: the focus write queued but not yet begun.
 *  Requests made while it waits join it, so a burst of key presses behind a
 *  slow commit costs one more write rather than one per press. Keyed by repo
 *  because two repos can hold the same ui-state block id. */
const queuedFocusWrites = new WeakMap<Block['repo'], Map<string, QueuedFocusWrite>>()

/** Atomically move focus to `blockId` and set the edit flag in one tx.
 *
 *  Focus is a rendered location, not just a logical block id: the
 *  same block can appear in the outline, backlinks, and any number of
 *  embeds at once. The render scope disambiguates those copies while
 *  keeping selection state separately keyed by block id.
 *
 *  `selection` is where the target's editor puts the caret, in the commit
 *  that mounts it, so it is written in this same tx. Written after the focus
 *  move, it misses that mount. Written before, in a tx of its own, a pending
 *  selection write from the editor being left can land between the two and
 *  replace it, because focus has not moved yet (see
 *  `storeEditorSelectionIfFocused`).
 *
 *  A request made while an earlier one for the same ui-state block is still
 *  waiting to begin, with no other tx requested since, joins that tx: it
 *  writes what the joined requests would have written one tx each
 *  (`foldFocusRequests`), and every joined caller's promise settles with that
 *  commit, so an awaiting caller observes the newest focus rather than its own.
 *
 *  Returns the tx-commit promise so callers that need to observe
 *  focus-derived state next can `await` instead of racing propagation. */
export const focusBlock = async (
  uiStateBlock: Block,
  blockId: string,
  options: {
    edit?: boolean
    renderScopeId?: string
    selection?: Omit<EditorSelectionState, 'blockId'>
  } = {},
): Promise<void> => {
  const {edit = false, renderScopeId, selection} = options
  const repo = uiStateBlock.repo
  // Match the legacy `setIsEditing` read-only gate: a viewer can't
  // transition into edit mode, but it can still mark focus (highlight,
  // nav anchor).
  const targetEdit = edit && !repo.isReadOnly
  const currentLocation = peekFocusedBlockLocation(uiStateBlock)
  const fallbackRenderScopeId = currentLocation?.blockId === blockId
    ? currentLocation.renderScopeId
    : uiStateRenderScopeId(uiStateBlock, blockId)
  const request: FocusRequest = {
    location: {blockId, renderScopeId: renderScopeId ?? fallbackRenderScopeId},
    targetEdit,
    selection,
  }
  if (selection) dropLiveEditorCaret(uiStateBlock)
  flushPendingEditorContent()

  let queued = queuedFocusWrites.get(repo)
  if (!queued) queuedFocusWrites.set(repo, queued = new Map())
  const waiting = queued.get(uiStateBlock.id)
  // Only while no other tx was requested since: a write requested in between
  // (an edit-mode exit, `setIsEditing`) must still land between the two.
  if (waiting && waiting.requestedAt === repo.writesRequested) {
    waiting.requests.push(request)
    return waiting.committed
  }

  const write: QueuedFocusWrite = {requests: [request], committed: Promise.resolve(), requestedAt: 0}
  // Released when the tx BEGINS, before it reads `requests`: a request made
  // after that would miss the fold, so it needs a write of its own.
  const release = () => { if (queued.get(uiStateBlock.id) === write) queued.delete(uiStateBlock.id) }
  queued.set(uiStateBlock.id, write)
  write.committed = repo.tx(async tx => {
    release()
    // An edit request sets both fields outright, so a batch opening with one
    // never reads what it replaces.
    const current = write.requests[0].targetEdit ? undefined : (await tx.get(uiStateBlock.id))?.properties
    const next = foldFocusRequests({
      location: focusedBlockLocationFromProperties(current),
      editing: isEditingFromProperties(current),
      selection: undefined,
    }, write.requests)
    if (next.selection) await tx.setProperty(uiStateBlock.id, editorSelection, next.selection)
    await tx.setProperty(uiStateBlock.id, focusedBlockLocationProp, next.location)
    await tx.setProperty(uiStateBlock.id, isEditingProp, next.editing)
  }, {scope: ChangeScope.UiEphemeral, description: 'focus block'})
    // A tx refused before it began must not leave every later request joining it.
    .finally(release)
  write.requestedAt = repo.writesRequested
  return write.committed
}

/** Move focus off `from`, whose row has gone, to `to` — but only if focus is
 *  still at `from` when the tx commits. Read inside the tx for the reason
 *  {@link storeEditorSelectionIfFocused} gives: the gesture that removed the row
 *  can have a focus move of its own waiting, and that one has to win. */
export const moveFocusFrom = async (
  uiStateBlock: Block,
  from: FocusedBlockLocation,
  to: FocusedBlockLocation,
): Promise<void> => {
  flushPendingEditorContent()
  await uiStateBlock.repo.tx(async tx => {
    const location = focusedBlockLocationFromProperties((await tx.get(uiStateBlock.id))?.properties)
    if (!sameFocusedBlockLocation(location, from)) return
    await tx.setProperty(uiStateBlock.id, focusedBlockLocationProp, to)
    await tx.setProperty(uiStateBlock.id, isEditingProp, false)
  }, {scope: ChangeScope.UiEphemeral, description: 'move focus off a removed row'})
}

/** Store an editor's own selection — but only if its block (in
 *  `renderScopeId`, when given) still has focus when the tx commits.
 *
 *  An editor stores its selection on a debounce, so the write can fire while
 *  a navigation away from it is under way. Once focus moves, the stored
 *  selection is the navigation's placement for the target, and this write
 *  would replace it. The focus check reads INSIDE the tx for the reason
 *  `exitEditModeForBlock` gives: the cache does not show a focus move until
 *  its tx commits, so a check against it passes for a write queued behind
 *  that tx. */
export const storeEditorSelectionIfFocused = async (
  uiStateBlock: Block,
  selection: EditorSelectionState,
  renderScopeId?: string,
): Promise<void> => {
  await uiStateBlock.repo.tx(async tx => {
    const location = focusedBlockLocationFromProperties((await tx.get(uiStateBlock.id))?.properties)
    if (!isLocationOfBlock(location, selection.blockId, renderScopeId)) return
    await tx.setProperty(uiStateBlock.id, editorSelection, selection)
  }, {scope: ChangeScope.UiEphemeral, description: 'store editor selection'})
}

/** Exit edit mode on behalf of `blockId` — but only if that block still
 *  owns edit mode when the tx commits.
 *
 *  `isEditing` is a single flag shared across the UI-state surface, so an
 *  unconditional clear is identity-less: it can't tell *whose* edit mode it
 *  ends. During a block→block tap the tapped block's `focusBlock(edit:true)`
 *  and the outgoing editor's blur-driven exit race. An anonymous clear that
 *  commits *after* the handoff clobbers the flag the new block just set,
 *  dropping edit mode entirely (on a soft keyboard it hides, needing a
 *  second tap) — and it only misfires under that timing, which is why it
 *  doesn't repro on fast/native paths.
 *
 *  Reading the focused location INSIDE the tx (commit-consistent — the same
 *  `tx.get` pattern `focusBlock` uses to preserve edit mode) makes this a
 *  compare-and-swap: whichever of the two txs commits second sees the
 *  other's effect, so both interleavings settle on the tapped block editing.
 *  Unlike a DOM-focus heuristic it's oblivious to *where* focus physically
 *  sits (the iOS soft-keyboard proxy input, the incoming block's shell, …). */
export const exitEditModeForBlock = async (
  uiStateBlock: Block,
  blockId: string,
  renderScopeId?: string,
): Promise<void> => {
  flushPendingEditorContent()
  await uiStateBlock.repo.tx(async tx => {
    const location = focusedBlockLocationFromProperties((await tx.get(uiStateBlock.id))?.properties)
    // Another block owns the focused location now (or a different render-scope
    // copy of this block does) → the handoff already moved on; not ours to clear.
    if (location && location.blockId !== blockId) return
    if (location && renderScopeId !== undefined && location.renderScopeId !== renderScopeId) return
    await tx.setProperty(uiStateBlock.id, isEditingProp, false)
  }, {scope: ChangeScope.UiEphemeral, description: 'exit edit mode'})
}

export { requestEditorFocus } from './openEditorState'

// Re-export PropertySchema for callers who want to type-narrow.
export type { PropertySchema }

// ──── Kernel bundle ────

/** Every kernel-owned property seed in one array. Consumed by
 *  `kernelDataExtension` through `definitionSeedsFacet`; the workspace-bound
 *  registry synthesizes the corresponding behavioral entries and identities.
 *
 *  Heterogeneous seed declarations flatten through
 *  `AnyPropertySeedDeclaration` for storage in the array — the precise
 *  per-property types stay at the export sites and reach typed callers
 *  via the handle reference (`block.set(typesProp, ...)` etc.). */
export const KERNEL_PROPERTY_SEEDS: readonly AnyPropertySeedDeclaration[] = [
  // UI-state schemas
  showPropertiesProp,
  propertyDisplayProp,
  isEditingProp,
  topLevelBlockIdProp,
  focusedBlockLocationProp,
  activePanelIdProp,
  scrollTopProp,
  panelViewModeProp,
  panelMaximizedProp,
  layoutColumnWeightProp,
  editorSelection,
  editorFocusRequestProp,
  selectionStateProp,
  // UserPrefs schemas
  propertyDisplayDefaultProp,
  // BlockDefault schemas
  isCollapsedProp,
  typesProp,
  rendererProp,
  rendererNameProp,
  createdAtProp,
  sourceBlockIdProp,
  aliasesProp,
  migrationClaimantProp,
  migrationClaimedAtProp,
  migrationCompletedAtProp,
  // extension block fields
  extensionNameProp,
  extensionDescriptionProp,
  // property-schema fields
  propertyNameProp,
  presetIdProp,
  presetConfigProp,
  propertyChangeScopeProp,
  propertyDefaultProp,
  propertyHiddenProp,
  propertyHideInOutlineProp,
  seedKeyProp,
  seedRevisionProp,
  // block-type fields
  blockTypeLabelProp,
  blockTypeDescriptionProp,
  blockTypePropertiesProp,
  blockTypeHideFromBlockDisplayProp,
  blockTypeColorProp,
  blockTypeTypeIdProp,
  blockTypeHideFromCompletionProp,
  // user page fields
  userIdProp,
]
