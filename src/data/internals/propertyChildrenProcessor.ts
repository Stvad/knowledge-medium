/**
 * Property-children convergence processors (docs/properties-as-blocks-migration.html §5).
 * Both are PERMANENT machinery, not migration scaffolding,
 * and both are gated on the workspace flip column
 * (`workspaces.properties_migration` at or past 'children') — in an
 * un-flipped workspace neither recognizes nor writes anything (dormant).
 *
 *   core.projectPropertyChildren (children → cell): watches structural /
 *   content changes to field and value rows and rebuilds the affected
 *   parents' `properties_json` keys from their value children. This keeps
 *   manual tree edits of field/value rows convergent with the cell — and
 *   under §5's merge semantics the children are the ONLY property truth
 *   that crosses sync; the cell is a local read surface.
 *
 *   core.materializePropertyChildren (cell → children): watches
 *   `properties` and find-or-creates field/value children for changed keys.
 *   This is the convergence path for raw cell writes (importers, plugins,
 *   `tx.update({properties})`) — NOT for sync arrivals (those never pass
 *   through repo.tx; slice C's arrival reconcile re-projects from children
 *   instead, per the §5 one-direction rule).
 *
 * WHY THE PAIR DOESN'T PING-PONG (§5 callout — load-bearing invariants; a
 * refactor that breaks either turns the pair into a loop or a divergence
 * engine):
 *   1. IDEMPOTENCE — every write here is skipped when output already equals
 *      input (content compares, `propertiesEqual` short-circuit), so a
 *      dual-write's round-trip through both processors is a no-op.
 *   2. DETERMINISTIC DUPLICATE RESOLUTION — survivors are picked by
 *      `ORDER BY order_key, id`, so every replica collapses duplicates to
 *      the same rows.
 * KNOWN single-pass wrinkle (accepted): within ONE tx, `setProperty` then a
 * raw bag write that removes the same key nets to "no cell change" for
 * MATERIALIZE (net-diff semantics), so the dual-write's children survive
 * and PROJECT restores the key over the raw writer's final bag — mixed
 * setProperty+raw shapes in one tx are order-blind. The same net diff makes
 * a cell write that changes a key beat a LATER same-tx deletion or rewrite of
 * that key's value child: MATERIALIZE re-adds the member from the final cell.
 * Split the writes across txs for last-write-wins semantics.
 *
 * Also load-bearing (§5): a cell key with NO child rows at all is pending
 * materialization for the projection direction — reprojection only rebuilds
 * keys whose (parent, fieldId) was actually touched by a child change, and
 * the materialize direction is what creates children; absent children never
 * license deleting a cell key here.
 */

import {
  CORE_BLOCK_MERGED_EVENT,
  defineSameTxProcessor,
  memberCodecOf,
  type AnyPropertySchema,
  type BlockData,
  type ChangedRow,
  type NewBlockData,
  type ResolvedPropertySchema,
  type SameTxCtx,
  type Tx,
} from '@/data/api'
import type { ProposedValueChild } from '@/data/api/tx'
import { keyAtStart, keysBetween } from '@/data/orderKey'
import {
  awaitsReferenceTarget,
  childContentsToEncodedPropertyValue,
  encodedPropertyValueToChildContents,
  scalarValueRow,
  scalarDuplicates,
  valueChildContentToEncoded,
  getPropertyFieldTargetId,
  fieldValueChildren,
  fieldRowsForSchema,
  isFieldValueChild,
  isPropertyFieldInstance,
  memberKeysFor,
  propertiesEqual,
  propertyCellValueRejection,
  readRefValue,
  propertyFieldContent,
  unionValuesAcrossFieldRows,
} from '@/data/propertyChildren'
import { jsonValuesEqual, persistedJsonKey } from './jsonCanonical'
import { changedSince } from './replayMerge'
import { storedPropertyValue } from '@/data/rowProperty'
import { deleteSubtreeAnnouncedInTx, deleteSubtreeInTx } from '@/data/subtreeDelete'
import { deriveReferenceColumns, sameTxReferenceTargetLookups } from './referenceTargetProcessor'
import { mintPropertyChildRow } from './propertyChildMint'
import { PropertyEditRefusedError } from './propertyEditRefusal'

export const MATERIALIZE_PROPERTY_CHILDREN_PROCESSOR_NAME = 'core.materializePropertyChildren'
export const PROJECT_PROPERTY_CHILDREN_PROCESSOR_NAME = 'core.projectPropertyChildren'

/** fieldId → the schema the projection uses. Winners only: shadowed losers
 *  stay fieldId-recognizable at READ sites (§6) but are excluded from the
 *  name map and the cell projection, so here they resolve to undefined. */
type ResolveFieldSchema = (fieldId: string) => AnyPropertySchema | undefined
/** name → schema for the materialize direction (cell keys are name-keyed). */
type ResolveNameSchema = (name: string) => (AnyPropertySchema & {fieldId: string}) | undefined

interface PropertyChildrenLookups {
  resolveFieldSchema: ResolveFieldSchema
  resolveNameSchema: ResolveNameSchema
  /** Row edits are authoritative for these cells in the deferred pass. */
  editedCells?: AffectedOwners
}

/** The projection direction's lookup half, on its own: raw repair paths
 *  (`Repo.stampReferenceTargets`) re-project owner cells without a
 *  materialize direction to feed. */
export type ProjectionLookups = Pick<PropertyChildrenLookups, 'resolveFieldSchema'>

/** The materialize direction's half. Cell keys are name-keyed, so this
 *  direction never resolves a fieldId — which lets a caller that already
 *  knows which schemas it is materializing supply just those, instead of a
 *  whole workspace resolver (`mergeBlocksInTx`'s pre-backfill catch-up). */
export type MaterializeLookups = Pick<PropertyChildrenLookups, 'resolveNameSchema' | 'editedCells'>

/** The fields the projection direction reads off a changed row. Narrower
 *  than `BlockData` so a repair path can retain a few columns per stamped
 *  row instead of whole rows (bags + references) across a workspace scan. */
export type ProjectableRow =
  Pick<BlockData, 'id' | 'parentId' | 'workspaceId' | 'referenceTargetId' | 'isFieldForm'>

/**
 * `full` — the projection is authoritative: children are truth, so a field
 * set with no parseable value UNSETS the owner's key (§9's default-value
 * rule), except as {@link projectFieldValue} holds a member awaiting its
 * reference target. Only correct inside a `settledWrites` processor, which stops the
 * follow-on materialize reading that unset as a user deleting the key.
 *
 * `additive` — the caller did not observe user intent and its write is NOT
 * settled, so it may only GIVE an owner a key it lacks. Never unset, never
 * overwrite. This is the raw-stamp repair path: for the whole window between
 * a workspace flipping and its backfill landing, every owner holds cell keys
 * with no field rows at all, and a `full` re-projection there would read
 * "nothing parses" as "unset" and drive materialize into tombstoning the
 * very rows it just recognized.
 */
export type ProjectionMode = 'full' | 'additive'

const lookupsFor = (ctx: SameTxCtx, workspaceId: string): PropertyChildrenLookups => ({
  resolveFieldSchema: (fieldId) => {
    const resolution = ctx.resolvePropertySchemaField(workspaceId, fieldId)
    return resolution.status === 'resolved' ? resolution.schema : undefined
  },
  resolveNameSchema: (name) => {
    const resolution = ctx.resolvePropertySchemaName(workspaceId, name)
    return resolution.status === 'resolved'
      ? resolution.schema as ResolvedPropertySchema<unknown>
      : undefined
  },
})

// ─── children → cell (project) ───────────────────────────────────────────

/** Owner id → the fields on that owner this pass must re-project, each carrying
 *  the schema resolution that admitted it. Grouped by OWNER because every read
 *  and the write below are per-owner: an owner with *k* touched properties
 *  costs one `get` + one `childrenOf` + one `update`, not *k* of each. The
 *  `setProperties` fan-out and the one-time cell→children pass both hit this
 *  with several fields on one row. */
type AffectedOwners = Map<string, AffectedOwner>

interface AffectedOwner {
  readonly fields: Map<string, AnyPropertySchema>
  /** Per field, by row id: the BEFORE states of its value rows this tx removed
   *  or rewrote, so a projection holding a pending member still applies the
   *  change ({@link projectFieldValue}). */
  readonly departed: Map<string, Map<string, BlockData>>
  /** A field or value row the user wrote in this tx (`SameTxCtx.hasUserWrite`)
   *  reaches this owner, so a changed cell is the user's edit of the owner and
   *  is stamped as `setProperty` stamps one. Otherwise the cell write is
   *  bookkeeping and keeps the owner's edit time. An importer that wrote field
   *  rows itself with `sourceTimestamps` would see its owner stamped `now`;
   *  none does (Roam import writes the cell, and materialize's children are
   *  not user writes). */
  userEdited: boolean
}

const addAffectedProjection = (
  out: AffectedOwners,
  parentId: string | null,
  fieldId: string | undefined,
  lookups: ProjectionLookups,
  userEdited: boolean,
): void => {
  if (parentId === null) return
  if (fieldId === undefined) return
  // Resolved ONCE, here, and carried: this is the gate that admits a field at
  // all, so a re-resolve downstream is both a second lookup and a branch
  // nothing can reach.
  const schema = lookups.resolveFieldSchema(fieldId)
  if (!schema) return
  let owner = out.get(parentId)
  if (owner === undefined) {
    owner = {fields: new Map(), departed: new Map(), userEdited: false}
    out.set(parentId, owner)
  }
  owner.fields.set(fieldId, schema)
  owner.userEdited ||= userEdited
}

/** Reads a parent row at most once per collection pass. The processor path
 *  feeds the pass the before AND after of every changed row, and both sides of
 *  one change share a parent, so the repeat is that path's ordinary case rather
 *  than an edge one; a caller that passes a single row state (the stamp repair)
 *  simply never hits the memo. Only sound while nothing writes — see its
 *  construction in {@link reprojectOwnersForRowStates}. */
type ParentReader = (id: string) => Promise<BlockData | null>

/** Walk up at most two levels from a changed row to the (parent, fieldId)
 *  pairs it can affect: the row as a field row (parent = owning block), and
 *  the row as a value child (parent = field row → owning block). Both the
 *  before and after sides of a move are collected by the caller. */
const collectAffectedProjection = async (
  out: AffectedOwners,
  row: ProjectableRow | null,
  lookups: ProjectionLookups,
  readParent: ParentReader,
  userEdited: boolean,
): Promise<void> => {
  if (row === null) return
  // The row as a FIELD ROW (parent = owning block): §9 selection keys on
  // the bit — an unmarked ref row is never a field row. The before side of
  // a bit change carries its own snapshot's bit, so a row that just left
  // the marked form still re-projects (drops) its old key.
  if (row.isFieldForm === true) {
    addAffectedProjection(out, row.parentId, getPropertyFieldTargetId(row), lookups, userEdited)
  }

  const field = await valueChildField(row, readParent)
  if (field !== null) addAffectedProjection(out, field.ownerId, field.fieldId, lookups, userEdited)
}

/** The row as a VALUE child: its field row's owner and field. Only a marked
 *  parent is a field row, and only a non-marked row is its value. */
const valueChildField = async (
  row: ProjectableRow, readParent: ParentReader,
): Promise<{ownerId: string; fieldId: string} | null> => {
  if (row.parentId === null) return null
  const parent = await readParent(row.parentId)
  if (parent === null || parent.parentId === null) return null
  if (parent.isFieldForm !== true || !isFieldValueChild(row)) return null
  const fieldId = getPropertyFieldTargetId(parent)
  return fieldId === undefined ? null : {ownerId: parent.parentId, fieldId}
}

/** The value a schema's field rows project onto their owner's cell, in
 *  deterministic `(order_key, id)` order — `undefined` when nothing parses,
 *  which §9 reads as "key unset" while the rows stay visible and fixable in
 *  the tree. Single-valued reads its first decodable or pending row; multi-valued
 *  AGGREGATES the members (`childContentsToEncodedPropertyValue` owns both
 *  rules, and the dedupe that makes divergence and multiplicity one shape).
 *
 *  Across ALL of a schema's field rows, not just the first: duplicate field
 *  rows are a transient conflict that `collapseDuplicateFieldRow` resolves by
 *  making one row's values PEERS of the other's, so reading only one would
 *  drop members that are about to become siblings anyway.
 *
 *  Over values already read: each of one schema's live field rows' value
 *  children, field rows and values both in `(order_key, id)` order. Cell
 *  WRITERS and the read-only audit go through {@link projectFieldValue}. */
export const projectFieldRowValues = (
  schema: AnyPropertySchema,
  perFieldRow: readonly (readonly (Pick<BlockData, 'id' | 'content'> & {readonly referenceTargetId?: string | null})[])[],
  storedWhileAwaiting: unknown,
): unknown | undefined => {
  // NO field row at all: the key is unset. That is the only thing that unsets a
  // multi-valued property, and it is the precondition
  // `childContentsToEncodedPropertyValue` is documented to be called under —
  // it answers `[]` for a live field row with nothing parseable under it.
  if (perFieldRow.length === 0) return undefined
  // `unionValuesAcrossFieldRows` owns what happens across the rows.
  return childContentsToEncodedPropertyValue(
    schema, unionValuesAcrossFieldRows(schema, perFieldRow), storedWhileAwaiting)
}

type ValueRowState = Pick<BlockData, 'id' | 'content'> & {readonly referenceTargetId?: string | null}

/** The value a field's rows give its owner's cell. Every writer of a
 *  child-backed cell asks this, so none can disagree about a member this device
 *  cannot read yet; a block merge is the exception, and says why.
 *
 *  A single value is {@link projectFieldRowValues}, whose decoder already holds
 *  `stored` for a pending row ahead of the first readable one. A list is too,
 *  until one of its value rows awaits its reference target
 *  ({@link awaitsReferenceTarget}). That member is unknown on this device, not
 *  absent, so the rows' lack of it is no evidence it was removed, and the write
 *  becomes `stored` with the caller's change applied
 *  ({@link withPendingMembersKept}). `departed` are the BEFORE states of the
 *  value rows that change removed or rewrote. */
export const projectFieldValue = (
  schema: AnyPropertySchema,
  perFieldRow: readonly (readonly ValueRowState[])[],
  stored: unknown,
  departed: readonly ValueRowState[] = [],
): unknown | undefined => {
  const projected = projectFieldRowValues(schema, perFieldRow, stored)
  if (memberCodecOf(schema.codec) === undefined
    || !perFieldRow.some(rows => rows.some(row => awaitsReferenceTarget(schema, row)))) return projected
  const removed = departed.flatMap(row => projectFieldRowValues(schema, [[row]], undefined) as unknown[])
  return withPendingMembersKept(stored, projected, removed)
}

/** A stored list with a change applied, while a pending member keeps the rows
 *  from answering for the whole list. Each member is held as many times as the
 *  rows give it or as `stored` does less the copies the change `removed`,
 *  whichever is more: stored members first in stored order, then the projected
 *  ones it adds. An absent key takes the projection; a stored value that is not
 *  a list is kept as it is. */
export const withPendingMembersKept = (
  stored: unknown, projected: unknown | undefined, removed: readonly unknown[],
): unknown | undefined => {
  if (stored === undefined) return projected
  if (!Array.isArray(stored) || !Array.isArray(projected)) return stored
  const countOf = (members: readonly unknown[]): Map<string, number> => {
    const counts = new Map<string, number>()
    for (const member of members) {
      const key = persistedJsonKey(member)
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    return counts
  }
  const inStored = countOf(stored)
  const inProjected = countOf(projected)
  const inRemoved = countOf(removed)
  const taken = new Map<string, number>()
  const take = (member: unknown): boolean => {
    const key = persistedJsonKey(member)
    const held = Math.max(inProjected.get(key) ?? 0, (inStored.get(key) ?? 0) - (inRemoved.get(key) ?? 0))
    const already = taken.get(key) ?? 0
    if (already >= held) return false
    taken.set(key, already + 1)
    return true
  }
  return [...stored.filter(take), ...projected.filter(take)]
}

/** Re-project ONE owner's cell for every field of it this pass touched.
 *
 *  The `childrenOf` read is hoisted out of the field loop because it is
 *  invariant across it: the only write here is the owner's OWN cell, which
 *  changes no child, and post-commit processors cannot run mid-tx. */
const reprojectOwner = async (
  tx: Tx,
  parentId: string,
  {fields, departed, userEdited}: AffectedOwner,
  mode: ProjectionMode,
): Promise<void> => {
  const parent = await tx.get(parentId)
  if (parent === null || parent.deleted) return
  // No interior gate (§9 flat recognition): ANY block — value rows and
  // field rows included — hosts field rows via its `::` children, and its
  // cell projects from them like every other owner's. The old hazard (a
  // ref-typed value misread as a field row of its parent) is structurally
  // gone: unmarked rows never classify.
  const children = await tx.childrenOf(parentId, undefined)
  const nextProperties = {...parent.properties}
  // Both additive checks are PER FIELD, never hoisted to the owner: they ask
  // about one property name and one property's field rows.
  for (const [fieldId, schema] of fields) {
    // Additive mode stops at a key the owner already holds — BEFORE the value
    // scan, since the answer can't change the outcome. Both directions are
    // unsafe from an unsettled caller: an unset cascades into materialize
    // tombstoning the rows, and an overwrite silently replaces a cell value
    // the user still owns (reconciling a populated cell against children is
    // the backfill's job, not a background repair's). Asked of the value being
    // BUILT, not of the snapshot, so a key an earlier field of this same owner
    // just added is one this field may not overwrite either — two fieldIds
    // resolve to one name whenever a definition is shadowed (§6).
    if (mode === 'additive' && Object.hasOwn(nextProperties, schema.name)) continue
    const fieldRows = fieldRowsForSchema(children, fieldId)
    // Additive mode also declines to break a TIE: adding the key is unsettled,
    // so materialize follows and `collapseDuplicateFieldRow` reaps the loser —
    // a background repair must not reap a user's row. Accepted cost: post-flip
    // both rows are recognized and hidden, and the key stays unset, until a
    // write to that property name or a rename migration converges them.
    // Editing the OWNER does not help — `collectAffectedProjection` maps a
    // CHANGED row through its own bit or its parent's.
    if (mode === 'additive' && fieldRows.length > 1) continue
    // Denoted-value rule (§5): only DIRECT value children are read — a comment
    // deep under a value child never re-projects the owner.
    const perFieldRow: BlockData[][] = []
    for (const fieldRow of fieldRows) perFieldRow.push(await fieldValueChildren(tx, fieldRow.id))
    const projected = projectFieldValue(
      schema, perFieldRow, storedPropertyValue(nextProperties, schema.name), [...departed.get(fieldId)?.values() ?? []])
    if (projected === undefined) {
      // LIVE field rows with no parseable value ⇒ key unset (default-value
      // rule, §9). A key with NO field rows AT ALL is only reachable here via
      // a child change that just deleted the last one — the deletion won.
      delete nextProperties[schema.name]
    } else {
      nextProperties[schema.name] = projected
    }
  }
  // Idempotence short-circuit (§5 invariant 1).
  if (propertiesEqual(parent.properties, nextProperties)) return
  await tx.update(parent.id, {properties: nextProperties}, userEdited ? undefined : {skipMetadata: true})
}

/**
 * Re-project every owner cell the given row STATES can affect — the
 * projection direction as a reusable unit, so the one place that knows how
 * a changed row maps to (owner, field) pairs stays the one place.
 *
 * `core.projectPropertyChildren` feeds it both sides of each change; the
 * raw column-repair paths (`Repo.stampReferenceTargets`, reached from the
 * per-open sweep and the alias-claim late-binding drain) feed it the rows
 * they stamped. Those write `reference_target_id` / `is_field_form` with a
 * bare UPDATE to preserve `updated_at`, which means NO processor observes
 * them — and a stamp that resolves a `::[[Foo]]` row's target is exactly
 * the moment that row starts being a recognized field row (§9 condition 3),
 * so without this call the owner's cell would never gain the key.
 *
 * Caller owns the flip gate: pre-flip there are no cells to project.
 *
 * `isUserWrite` is the tx's `SameTxCtx.hasUserWrite` (see
 * `AffectedOwner.userEdited`); repair paths omit it, since nothing they
 * project is a user's edit. An owner no user edit reached is left out while a
 * newer synced version of it is still to be applied: that version brings its own
 * cell. Accepted: where that cell disagrees with the children, it stays so until
 * a later write to the property, a day typed meanwhile included.
 * `departed` are the BEFORE states of the tx's changed rows
 * (`AffectedOwner.departed`); a stamp repair has none, since a row before its
 * stamp reads as no member.
 * `when` picks the properties to project; every one when omitted.
 */
export const reprojectOwnersForRowStates = async (
  tx: Tx,
  rowStates: Iterable<ProjectableRow | null>,
  lookups: ProjectionLookups,
  mode: ProjectionMode,
  {isUserWrite, departed = [], when}: {
    readonly isUserWrite?: SameTxCtx['hasUserWrite']
    readonly departed?: Iterable<BlockData>
    readonly when?: (ownerId: string, name: string) => boolean
  } = {},
): Promise<void> => {
  const affected: AffectedOwners = new Map()
  // Collection reads; re-projection writes. Keeping them as two loops is what
  // lets the parent memo be a plain cache — no write can land between the
  // read that fills it and a later hit on it.
  const parents = new Map<string, BlockData | null>()
  const readParent: ParentReader = async (id) => {
    const cached = parents.get(id)
    if (cached !== undefined) return cached
    const parent = await tx.get(id)
    parents.set(id, parent)
    return parent
  }
  for (const row of rowStates) {
    const userEdited = row !== null && (isUserWrite?.(row.id) ?? false)
    await collectAffectedProjection(affected, row, lookups, readParent, userEdited)
  }
  if (when !== undefined) {
    for (const [ownerId, {fields}] of affected) {
      for (const [fieldId, {name}] of fields) if (!when(ownerId, name)) fields.delete(fieldId)
    }
  }
  const addDeparted = (ownerId: string, fieldId: string, values: readonly BlockData[]): void => {
    const owner = affected.get(ownerId)
    if (owner === undefined) return
    let rows = owner.departed.get(fieldId)
    if (rows === undefined) owner.departed.set(fieldId, rows = new Map())
    for (const value of values) rows.set(value.id, value)
  }
  // Departures are judged entirely BEFORE the tx: a row's field and owner as
  // they were, and a moved field row's values as they were.
  const before = new Map<string, BlockData>()
  for (const row of departed) before.set(row.id, row)
  const readBefore: ParentReader = async (id) => before.get(id) ?? readParent(id)
  for (const row of before.values()) {
    const field = await valueChildField(row, readBefore)
    if (field !== null) addDeparted(field.ownerId, field.fieldId, [row])
    // A field row that moved or was re-targeted takes its values with it, so
    // they depart through it, whether or not they changed too. Accepted: a
    // value created or moved in under it in the same tx reads as one it held.
    const fieldId = row.isFieldForm === true ? getPropertyFieldTargetId(row) : undefined
    if (fieldId !== undefined && row.parentId !== null) {
      const values = await fieldValueChildren(tx, row.id)
      addDeparted(row.parentId, fieldId, values.map(value => before.get(value.id) ?? value))
    }
  }
  for (const [parentId, owner] of affected) {
    if (!owner.userEdited && await tx.awaitsSyncedVersion(parentId)) continue
    await reprojectOwner(tx, parentId, owner, mode)
  }
}

/** One row of an undo entry: the side a replay restores it `from`, the side it
 *  restores it `to`, and the row as it was `before` the replay. */
export interface ReplayedRow {
  readonly from: BlockData | null
  readonly to: BlockData | null
  readonly before: BlockData | null
}

/** The projection for a replay, which runs no processor.
 *
 *  An entry restores a cell to what its rows said when its tx committed. That is
 *  exact until something is written since: a member another writer added has a
 *  row the entry does not hold, and a value whose name resolved late reached the
 *  cell in a transaction of its own. So a cell is read off its rows again when
 *  the entry holds a row of it and either that row or the cell has changed since,
 *  the replay pointed a row of it at another page (`relinked`), or it took the
 *  property away and another writer's field row for it is left.
 *
 *  Any other cell stays as restored: it may disagree with its rows for a reason
 *  of its own. One it must never touch is a value stored before the workspace
 *  kept properties as rows, whose first rows the entry made: the cell is the
 *  only copy, and those rows are gone again. Another is one whose definition
 *  the entry restores too: the registry holds the replayed-away codec until
 *  this tx commits, and reading the restored rows with it unsets them all. */
export const reprojectOwnersAfterReplay = async (
  tx: Tx,
  entry: readonly ReplayedRow[],
  relinked: readonly BlockData[],
): Promise<void> => {
  const changed = entry.filter(({from, to, before}) => before !== null && changedSince(before, from, to))
  const departing = entry.flatMap(({from: fieldRow, to}) => {
    const fieldId = fieldRow === null ? undefined : getPropertyFieldTargetId(fieldRow)
    return fieldRow?.isFieldForm === true && (to === null || to.deleted) && fieldRow.parentId !== null && fieldId !== undefined
      ? [{fieldRow, ownerId: fieldRow.parentId, fieldId}] : []
  })
  const stillSet: BlockData[] = []
  for (const {fieldRow, ownerId, fieldId} of departing) {
    if (fieldRowsForSchema(await tx.childrenOf(ownerId, undefined), fieldId).length > 0) stillSet.push(fieldRow)
  }
  const {workspaceId} = tx.meta
  if (workspaceId === null || changed.length + relinked.length + stillSet.length === 0) return
  if (!(await tx.isPropertyChildBackedWorkspace(workspaceId))) return

  const entryIds = new Set(entry.map(({from, to}) => (from ?? to)!.id))
  const lookups: ProjectionLookups = {
    resolveFieldSchema: fieldId => entryIds.has(fieldId)
      ? undefined
      : tx.resolvePropertyFieldSchema(workspaceId, fieldId) ?? undefined,
  }
  const restored = new Map(entry.flatMap(({to}) => to === null ? [] : [[to.id, to] as const]))
  const onlyInCell = new Map<string, Set<string>>()
  for (const {ownerId, fieldId} of departing) {
    const name = lookups.resolveFieldSchema(fieldId)?.name
    if (name === undefined || !Object.hasOwn(restored.get(ownerId)?.properties ?? {}, name)) continue
    onlyInCell.set(ownerId, (onlyInCell.get(ownerId) ?? new Set()).add(name))
  }
  const writtenCells = new Map(changed.map(({from, to, before}) =>
    [before!.id, new Set(changedPropertyNames((from ?? to)!.properties, before!.properties))] as const))

  await reprojectOwnersForRowStates(tx, entry.flatMap(row => [row.from, row.to]), lookups, 'full', {
    when: (ownerId, name) => (writtenCells.get(ownerId)?.has(name) ?? false) && !onlyInCell.get(ownerId)?.has(name),
  })
  const departed = [...changed.map(row => row.before!), ...relinked]
  await reprojectOwnersForRowStates(
    tx, [...departed, ...stillSet], lookups, 'full',
    {departed, when: (ownerId, name) => !onlyInCell.get(ownerId)?.has(name)},
  )
}

// ─── cell → children (materialize) ───────────────────────────────────────

export const changedPropertyNames = (
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>>,
): string[] => {
  const names = new Set([...Object.keys(before), ...Object.keys(after)])
  const changed: string[] = []
  for (const name of names) {
    if (!jsonValuesEqual(storedPropertyValue(before, name), storedPropertyValue(after, name))) {
      changed.push(name)
    }
  }
  return changed
}

/** What to do with a cell value the materialize direction cannot carry —
 *  `propertyCellValueRejection`'s question, which is wider than the codec
 *  decode alone (see the rejection comment at the throw for why `'reject'` is
 *  the default).
 *
 *  `'skip'` is for names whose value THIS TX DID NOT WRITE. Rejecting one of
 *  those refuses nothing the caller can be blamed for and instead makes the row
 *  permanently un-restorable — a tombstoned row has no editing surface to
 *  repair the key from, so every later restore aborts the same way. The key is
 *  left as it was found (cell junk, no children); the next write to it rejects.
 *
 *  The policy is per CALL, so a caller reconciling both kinds of name splits
 *  them across two calls — see `materializeRevivedRow`. */
export type UndecodableCellPolicy = 'reject' | 'skip'

/** What the revival path knows about the tx it runs in. Every row the revival
 *  restores is a revived row in its own right, and splitting its names by who
 *  wrote them needs the bag this tx found it with. */
export type RevivalContext = Pick<SameTxCtx, 'txBaselineOf' | 'parentLivenessWhenTombstoned'>
/** Revival's whole view of the tx: which rows died, plus {@link RevivalContext}. */
export type RevivalHistory = RevivalContext & Pick<SameTxCtx, 'tombstonedDuringTx'>

export interface MaterializeOptions {
  /** See {@link UndecodableCellPolicy}. Default `'reject'`. */
  undecodable?: UndecodableCellPolicy
  /** Bring a name's TOMBSTONED field row back instead of minting a
   *  replacement, when it is the one candidate and no live one exists (#787,
   *  {@link revivalCandidates}) — and
   *  materialize every row that brings back as the revived row it is
   *  ({@link materializeRevivedRow}).
   *
   *  Opt-in, and only the revival path opts in: it re-materializes the whole
   *  restored bag and would mint a replacement field row anyway, so reviving
   *  changes which row id carries the property, not whether it comes back. The
   *  cell backfill has no such contract and would resurrect what the user
   *  reaped — declined there. */
  revive?: RevivalContext
  /** This call did not observe user intent for these names, so it may only ADD
   *  rows: never remove one, never rewrite one's content. The cell→children
   *  twin of the projection's `'additive'` mode, and for the same reason — an
   *  unobserved write must not be allowed to destroy what it did not see.
   *
   *  The revival path's untouched half is the caller: a restore re-materializes
   *  names the tx never wrote, from a cell that can be STALE against children a
   *  peer wrote while the owner was deleted, because sync-apply skips the
   *  parent-liveness trigger and lands an edit under a tombstoned row. Which
   *  side of a divergence is newer is not knowable here, so the tie goes to the
   *  children: post-flip they are the only property truth that crosses sync,
   *  and PROJECT heals the cell from them in the same tx.
   *
   *  Hence a name whose field row is ALREADY live takes no value from the
   *  cell — not even one its field row lacks. An empty field row is the
   *  children saying "unset" (a peer deleted the value), and so is a list
   *  missing a member: adding from the cell would resurrect that delete. Its
   *  duplicate field rows still fold, which moves rows and removes none.
   *  Adding values is for a name with no field row, or one this call just
   *  revived. */
  additive?: boolean
  /** The bag the write was made against. A list loses only members this held
   *  ({@link ReconcileOptions.previous}). Omitted: it held nothing, so no
   *  member is removed. */
  previous?: Readonly<Record<string, unknown>>
}

/** Restore the one tombstoned field row among `candidates` (see
 *  {@link revivalCandidates}), together with its value
 *  children — so a revived property keeps its row identity instead of being
 *  replaced by a fresh mint. Returns the ids it restored — none when nothing
 *  came back.
 *
 *  One level down and no further: the field row and its value. Everything
 *  BELOW that stays tombstoned — a comment thread under the value is ordinary
 *  user content, like any other descendant of a restored block. What it must
 *  stop being is STRANDED: minting left it under a tombstoned value child
 *  nothing would ever revive, so no path could reach it again. Reviving the
 *  two rows above it restores the chain, which is the difference between
 *  "still deleted" and "gone". The rows it restores are returned because each
 *  came back with its BAG, which makes it a revived row in its own right — see
 *  {@link materializeRevivedRow}.
 *
 *  A MULTI-VALUED property restores a row for each member `encoded` holds, so
 *  nothing else that writes those rows by id (an undo entry, a peer) meets a
 *  second row for the same member. A tombstone whose value the list lacks is a
 *  member the user DELETED, and stays one: an empty list revives none. Of
 *  several equal rows the last written comes back: the one the owner's delete
 *  took, not one an earlier edit removed. A clock that picks another costs row
 *  identity only, since the cell holds the value whichever row backs it.
 *
 *  For the field row and a single value there is ONE ambiguity rule: revive
 *  only what is unambiguous.
 *  Several tombstones for one definition from before this tx (an unset/re-set
 *  cycle before the owner was deleted), or several tombstoned values under one
 *  field row (a divergent conflict peer the user resolved by deleting it), are
 *  indistinguishable at revival time from rows the owner's own delete took
 *  down. Picking among them would need a rule that is deterministic across
 *  replicas AND right about which was live last; ordering gives the first, not
 *  the second, and guessing wrong resurrects a row the user deleted on purpose.
 *  So the ambiguous case revives nothing and the caller's loop mints from the
 *  cell — content converges either way, only identity is lost, and the
 *  tombstones stay reachable under a live parent instead of resurrected. */
const reviveTombstonedFieldRow = async (
  tx: Tx,
  schema: AnyPropertySchema,
  encoded: unknown,
  candidates: readonly BlockData[],
): Promise<string[]> => {
  if (candidates.length !== 1) return []
  const fieldRow = candidates[0]!
  // Bit-filtered per §9: a marked child is the field row's OWN machinery, never
  // one of its values.
  const isValue = (child: BlockData): boolean => child.isFieldForm !== true

  // Refuse BEFORE restoring anything, not after. Sync-apply skips the
  // parent-liveness trigger, so a LIVE value can sit under a tombstoned field
  // row, and restoring the field row would hand that value to the caller's
  // cell→child convergence, which overwrites its content with the local cell's.
  // This is also the ambiguity rule's live half — nothing live may hold the
  // slot — but the POSITION is what makes it a refusal rather than a repair.
  const liveValues = (await tx.childrenOf(fieldRow.id, undefined)).filter(isValue)
  if (liveValues.length > 0) return []

  await tx.restore(fieldRow.id)
  const values = (await tx.deletedChildrenOf(fieldRow.id)).filter(isValue)
  let revived: BlockData[]
  if (memberCodecOf(schema.codec) === undefined) {
    // Exactly one offers to fill the slot, and several are indistinguishable.
    revived = values.length === 1 ? values : []
  } else {
    const members = await tx.propertyValueChildContents(schema, encoded, fieldRow.workspaceId)
    const latestFirst = values.toSorted((a, b) => b.updatedAt - a.updatedAt)
    const {kept} = matchMemberValueChildren(schema, latestFirst, members.map(member => member.content))
    revived = kept.filter(row => row !== undefined)
  }
  for (const value of revived) await tx.restore(value.id)
  return [fieldRow.id, ...revived.map(value => value.id)]
}

/** Which of `fieldId`'s tombstoned field rows a revival may bring back, by
 *  each one's provenance in the write log. One this tx took down under a
 *  tombstoned owner went with the owner, so the property was still set when the
 *  owner died: those are the candidates, and nothing older competes with them.
 *  One taken down under a LIVE owner was deleted on its own and is never a
 *  candidate. When that is the tx's only word on the property, it outranks the
 *  tombstones from before the tx too, and `deletedOnItsOwn` says so. */
const revivalCandidates = async (
  tombstones: readonly BlockData[],
  fieldId: string,
  revive: RevivalContext,
): Promise<{candidates: BlockData[]; deletedOnItsOwn: boolean}> => {
  const withOwner: BlockData[] = []
  const beforeTx: BlockData[] = []
  let deletedOnItsOwn = false
  for (const tombstone of tombstones) {
    if (getPropertyFieldTargetId(tombstone) !== fieldId) continue
    const owner = await revive.parentLivenessWhenTombstoned(tombstone.id)
    if (owner === 'tombstoned') withOwner.push(tombstone)
    else if (owner === 'live') deletedOnItsOwn = true
    else beforeTx.push(tombstone)
  }
  if (withOwner.length > 0) return {candidates: withOwner, deletedOnItsOwn: false}
  return {candidates: deletedOnItsOwn ? [] : beforeTx, deletedOnItsOwn}
}

/** Materialize a row coming back from a tombstone. Its whole bag, not the
 *  diff: a restore usually leaves the bag identical, so a diff-only rule would
 *  schedule nothing (#778).
 *
 *  Split by WHO WROTE THE VALUE. A name this tx wrote is the user's word and
 *  materializes like any write, its decode rejection included. The rest of the
 *  bag was not observed — it can be stale against children a peer wrote while
 *  the row was dead — so it takes the untouched policy: never reject, only add,
 *  and nothing into a field row that is already live (`additive`). A PARTITION,
 *  not an overlap — overlapping is harmless only because the first call throws
 *  first, and that would leave call ORDER load-bearing.
 *
 *  ONE rule for every revived row: the one the processor sees restored, and
 *  each row the revival itself restores under it. Under §9 flat recognition a
 *  field row or a value row owns properties like any block, and the processor
 *  never sees those come back — the commit pipeline does not re-run a
 *  processor over its OWN writes. */
const materializeRevivedRow = async (
  tx: Tx,
  row: BlockData,
  lookups: MaterializeLookups,
  revive: RevivalContext,
): Promise<void> => {
  const baseline = revive.txBaselineOf(row.id)
  // `null`: created in this tx, so its whole bag is this tx's writing.
  // `undefined`: this tx has not written the row, so none of it is.
  const startBag = baseline === undefined ? row.properties : baseline?.properties ?? {}
  const written = changedPropertyNames(startBag, row.properties)
  const writtenNames = new Set(written)
  const untouched = Object.keys(row.properties).filter(name => !writtenNames.has(name))
  // No `previous`: the writes that changed these names reconciled eagerly.
  await materializePropertyChildrenForExistingRow(tx, row, lookups, written, {revive})
  await materializePropertyChildrenForExistingRow(
    tx, row, lookups, untouched, {undecodable: 'skip', additive: true, revive},
  )
}

/** Find-or-create/update/delete the field+value children for `names` on
 *  `row` from its cell values. Exported for slice C's one-time backfill,
 *  which points the same convergence at whole workspaces. */
export const materializePropertyChildrenForExistingRow = async (
  tx: Tx,
  row: BlockData,
  lookups: MaterializeLookups,
  names: readonly string[] = Object.keys(row.properties),
  opts: MaterializeOptions = {},
): Promise<void> => {
  const undecodable = opts.undecodable ?? 'reject'
  if (row.deleted) return
  if (names.length === 0) return

  let children = await tx.childrenOf(row.id, undefined)
  // Read once, on first need — most rows have no tombstoned field rows at all,
  // and the ones that do are asked about several names.
  let tombstones: BlockData[] | undefined

  for (const name of names) {
    const schema = lookups.resolveNameSchema(name)
    if (!schema) {
      // Unknown/shadowed/orphan key: leave the cell value untouched — §9's
      // orphan synthesis (slice C flip tooling) is what converts these,
      // never a silent skip-and-delete here.
      continue
    }
    if (lookups.editedCells?.get(row.id)?.fields.has(schema.fieldId)) continue
    const matchingChildren = fieldRowsForSchema(children, schema.fieldId)
    const encoded = storedPropertyValue(row.properties, name)

    if (encoded === undefined) {
      // Key removed from the cell by a LOCAL write: the delete is the
      // user's intent — soft-delete the backing children (recoverable via
      // history). Distinct from the §5 pending-materialization rule, which
      // is about ABSENT CHILDREN never licensing cell-key deletion.
      for (const child of matchingChildren) {
        await deleteSubtreeAnnouncedInTx(tx, child.id)
      }
      continue
    }

    const rejection = propertyCellValueRejection(schema, encoded)
    if (rejection) {
      // The cell holds a value its schema's codec refuses — almost always a
      // raw `tx.update({properties})` that bypassed `setProperty`'s encode
      // step (setProperty can't produce an undecodable value). Silently
      // skipping here left the cell and the value child PERMANENTLY
      // divergent: the cell keeps the junk, the child keeps its stale value,
      // and PROJECT never reconciles them (it watches content, not
      // `properties`) — so in a flipped workspace the junk even syncs to
      // peers. Reject the write instead — a processor throw propagates out of
      // the writeTransaction and rolls the whole tx back atomically, so the
      // bad cell value never lands.
      //
      // Deliberately ASYMMETRIC with PROJECT, which DROPS the cell key for an
      // undecodable *child* value (see find-replace's forced-write path):
      // there the child is user-authored truth we must preserve, so we drop
      // the derived cell projection; here the raw cell write is ITSELF the
      // mistake, with no authored form to keep — so we refuse it.
      //
      // NOTE for slice C's backfill: it points this same helper at whole
      // workspaces, where a PRE-EXISTING legacy junk value must not abort the
      // entire flip. That caller must catch per row and report the offending
      // block, not let one bad value throw the whole pass.
      if (undecodable === 'skip') continue
      throw undecodableCellValueError(name, row.id, schema, rejection)
    }

    // See `additive`: a live field row's values are the children's to decide.
    if (opts.additive && matchingChildren.length > 0) {
      await upsertFieldRow(tx, row, schema.fieldId, matchingChildren, true)
      continue
    }

    // Revive AFTER the rejection gate, never before it: a name the gate skipped
    // must be left exactly as the revival found it, and bringing its rows back
    // is not that — it would hand a stale child to a cell the skip declined to
    // touch, and post-flip the child is the side that wins.
    let fieldRows = matchingChildren
    if (opts.revive && fieldRows.length === 0) {
      tombstones ??= await tx.tombstonedPropertyFieldRows(row.workspaceId, row.id)
      const {candidates, deletedOnItsOwn} =
        await revivalCandidates(tombstones, schema.fieldId, opts.revive)
      // A field row the tx deleted under the live owner is the children's word,
      // as an empty live field row is: an untouched name is left for PROJECT to
      // unset. A written one has no candidate, so it mints a fresh row.
      if (deletedOnItsOwn && opts.additive) continue
      const revived = await reviveTombstonedFieldRow(tx, schema, encoded, candidates)
      if (revived.length > 0) {
        children = await tx.childrenOf(row.id, undefined)
        fieldRows = fieldRowsForSchema(children, schema.fieldId)
        for (const id of revived) {
          const restored = await tx.get(id)
          if (restored !== null && !restored.deleted) {
            await materializeRevivedRow(tx, restored, lookups, opts.revive)
          }
        }
      }
    }

    const fieldRow = await upsertFieldRow(
      tx, row, schema.fieldId, fieldRows, opts.additive,
    )
    await reconcileFieldValueChildren(tx, fieldRow, schema, encoded, {
      previous: opts.previous && storedPropertyValue(opts.previous, name), additive: opts.additive,
    })
  }
}

/**
 * Materialize the rows one pass changed. Normally that means each row's bag
 * DIFF — but a row coming back from a tombstone reconciles its WHOLE bag,
 * because the trigger there is LIVENESS, not the bag.
 *
 * A subtree delete tombstones the owner's field and value rows along with it
 * (§9 machinery traversal), and a revival — `tx.restore`, with or without a
 * properties patch — usually leaves the bag identical. The diff is then empty,
 * so a diff-only rule schedules nothing and the row comes back holding a cell
 * value with no child-backed truth under it: post-flip the children ARE the
 * property, so every reader that has moved to them sees it as missing (#778).
 *
 * "Coming back" is read off the tx's write log, never the event, and revived
 * rows are looked for among the event's rows AND their parents. Two shapes
 * need the parents:
 *   - a row deleted and restored in this ONE tx is live → live net, so only
 *     its dying field rows reach the event (#1211);
 *   - a row this tx re-marked or moved under a revived owner carries the bit
 *     its old content earned until DERIVE re-stamps it, so the first pass
 *     reads it as the wrong field row. The re-run pass sees it again with the
 *     fresh bit, and re-running the owner's revival is what heeds it (#1210).
 *
 * Undo/redo replay does NOT come through here — `applyRaw` drives each row to
 * its recorded snapshot with the same-tx pass skipped. It needs no revival
 * rule: the children written below land in the reviving tx's own snapshots, so
 * replaying that tx replays them too.
 */
const materializeChangedRows = async (
  tx: Tx,
  changedRows: readonly ChangedRow[],
  lookups: PropertyChildrenLookups,
  history: RevivalHistory,
): Promise<void> => {
  const revived = new Set<string>()
  for (const row of changedRows) {
    for (const id of [row.id, row.after?.parentId]) {
      if (id != null && history.tombstonedDuringTx(id)) revived.add(id)
    }
  }
  for (const row of changedRows) {
    if (row.after === null || row.after.deleted || revived.has(row.id)) continue
    // Materialize-everything (§9 flat recognition): field rows and value rows
    // grow their own `::` children like every other block — recognition
    // reclaims nested machinery at any depth, so the old interior/prospective
    // carve-outs are deleted.
    //
    // No `previous`, so no member is removed here: every writer that reaches
    // this pass already reconciled its rows eagerly against the bag it
    // replaced, and the tx-start bag is not what a later same-tx write saw.
    await materializePropertyChildrenForExistingRow(tx, row.after, lookups,
      changedPropertyNames(row.before?.properties ?? {}, row.after.properties))
  }
  for (const id of revived) {
    const row = await tx.get(id)
    if (row !== null && !row.deleted) await materializeRevivedRow(tx, row, lookups, history)
  }
}

/** Why one cell value could not become children, in the one wording both
 *  callers use.
 *
 *  The live writer THROWS this and the one-time pass RECORDS it, and the
 *  operator reads the same sentence either way. Naming the property and the
 *  block is the load-bearing part: `rejection.cause` is a `CodecError` that
 *  says only something like "expected string, got object", and a worklist entry
 *  carrying that plus a block id does not say which of that block's keys to
 *  repair. The cause is kept underneath for whoever wants the codec's own
 *  words. */
export const undecodableCellValueError = (
  name: string,
  blockId: string,
  schema: AnyPropertySchema,
  rejection: {reason: string; cause?: unknown},
): Error => new Error(
  `Cannot materialize property "${name}" on block ${blockId}: its cell ` +
  `value ${describeCellValueRejection(schema, rejection)}. Write property values ` +
  `through tx.setProperty / block.set, not a raw tx.update({properties}).`,
  {cause: rejection.cause},
)

/** Which of {@link propertyCellValueRejection}'s two legs refused, as a clause
 *  that follows "its cell value".
 *
 *  Its own export because the sentence is said at two grains: per BLOCK by the
 *  error above, and per KEY by the pre-flip survey, which names the key once
 *  over however many blocks hold it. The two must not drift — an operator
 *  reading the survey and then the run's worklist is reading about the same
 *  refusal. */
export const describeCellValueRejection = (
  schema: AnyPropertySchema,
  rejection: {reason: string},
): string =>
  rejection.reason === 'decode'
    ? `does not decode under the "${schema.codec.type}" codec`
    : `decodes under the "${schema.codec.type}" codec but cannot be written ` +
      'as a value child'

/** The field row a property implies under `owner`, as DATA.
 *
 *  Machinery inserts field rows FIRST among children (§9 ordering decision):
 *  fields cluster above content as an emergent default; orderKey stays
 *  user-owned afterwards. Born classified — both derived columns pre-stamped
 *  so the row classifies and projects within the same single pass. */
export const plannedFieldRow = (
  tx: Tx,
  owner: Pick<BlockData, 'id' | 'workspaceId'>,
  fieldId: string,
): NewBlockData & {parentId: string} => {
  const content = propertyFieldContent(fieldId)
  return {
    workspaceId: owner.workspaceId,
    parentId: owner.id,
    referenceTargetId: fieldId,
    isFieldForm: true,
    orderKey: keyAtStart(null),
    content,
    references: tx.derivedReferencesFor(content),
  }
}

/** The value children a cell value implies under a field row that has NONE —
 *  the create-only case, as DATA, so the one-time pass can hand a whole batch
 *  to `tx.createMany`. Its owners all predate it, so its rows take random ids,
 *  as `mintPropertyChildRow` would give them.
 *
 *  Proposed named links carry the target resolved in this transaction. */
export const valueChildRowsFor = (
  tx: Tx,
  fieldRow: Pick<BlockData, 'id' | 'workspaceId'>,
  contents: readonly ProposedValueChild[],
): NewBlockData[] => {
  const keys = keysBetween(null, null, contents.length)
  return contents.map((row, index) => ({
    workspaceId: fieldRow.workspaceId,
    parentId: fieldRow.id,
    orderKey: keys[index]!,
    ...row,
    references: tx.derivedReferencesFor(row.content),
  }))
}

/** Find-or-create the field row for `fieldId` under `owner`, keeping its
 *  content canonical and folding any duplicate field rows into the survivor.
 *  Returns the row whose value children the caller then reconciles.
 *
 *  Shared by `tx.setProperty`'s eager dual-write and the deferred materialize
 *  processor for the same reason `reconcileFieldValueChildren` is: the row the
 *  two writers find-or-create has to be the same row, born with the same
 *  derived columns.
 *
 *  Collapse happens HERE, before the caller reconciles: collapsing relocates a
 *  duplicate's value children under the survivor, and a reconcile that ran
 *  first would not see them — so for a list the members hiding under the
 *  duplicate survive a removal and the projection puts them straight back. */
export const upsertFieldRow = async (
  tx: Tx,
  owner: Pick<BlockData, 'id' | 'workspaceId'>,
  fieldId: string,
  existingRows: readonly BlockData[],
  /** See {@link MaterializeOptions.additive}. */
  additive = false,
): Promise<Pick<BlockData, 'id' | 'workspaceId'>> => {
  const content = propertyFieldContent(fieldId)
  const [primary, ...duplicates] = existingRows
  if (primary) {
    // An additive call leaves an existing row's content alone. A field row's
    // content is machinery, but the canonical `::((fieldId))` is not its only
    // legal spelling: `::[[Name]]` resolves to the same fieldId (measured), and
    // it is what a rename's clean 1-for-1 leaves behind — so canonicalizing
    // here reverts a respelling that arrived while the owner was deleted.
    if (!additive && primary.content !== content) await tx.update(primary.id, {content})
    for (const duplicate of duplicates) {
      await collapseDuplicateFieldRow(tx, primary.id, duplicate, additive)
    }
    return primary
  }
  // Machinery inserts field rows FIRST among children (§9 ordering
  // decision): fields cluster above content as an emergent default;
  // orderKey stays user-owned afterwards.
  const id = await mintPropertyChildRow(tx, plannedFieldRow(tx, owner, fieldId), {kind: 'field', fieldId})
  return {id, workspaceId: owner.workspaceId}
}

/**
 * Reconcile ONE field row's value children to `contents` — the content of each
 * value child, in sibling order, as {@link Tx.propertyValueChildContents}
 * computed it from the owner's cell.
 *
 * THE cell → children writer. `tx.setProperty`'s eager dual-write and the
 * deferred materialize processor both come through here, because the two must
 * not be able to disagree about what a cell value's children are; the pass over
 * a whole workspace and the deferred re-encode inherit it via the materializer.
 *
 * The two cases differ in what an EXTRA child means, which is why they are
 * named branches rather than one loop:
 *
 *   SINGLE-VALUED — the sibling set is a CONFLICT surface. One primary value
 *   child carries the value; a divergent peer is a merge's or a concurrent
 *   write's surfaced conflict and is KEPT (§9), with only exact duplicates of
 *   what we just wrote folded in.
 *
 *   MULTI-VALUED — the siblings ARE the value, multiplicity included. An extra
 *   child is a member, so "the list is now [a]" has to be able to remove one,
 *   and a cell asking for `[2, 2]` keeps two rows. A local write is intent, but
 *   only about the members its writer saw: the write REMOVES what `previous`
 *   held and the new value does not ({@link ReconcileOptions.previous}). Every
 *   other extra row stays, because concurrent writes diverge as ARRIVALS that
 *   never pass through here, and until the projection next runs the cell a
 *   caller builds its list from does not hold them.
 */
export interface ReconcileOptions {
  /** The cell value the write replaced. A list write removes a member row only
   *  while it is counted here and not in the new value, with multiplicity. A
   *  removed member a pending row may hold refuses the write
   *  ({@link removesMemberAPendingRowMayHold}).
   *
   *  A row outside that count was never in the cell the writer built its list
   *  from — a synced arrival, a member under a field row the cell never
   *  projected, an unparseable row — so removing it would delete a block, and
   *  everything nested under it, that the writer never saw. Omitted, or a value
   *  that does not decode: the cell held nothing a reader could see. */
  previous?: unknown
  /** See {@link MaterializeOptions.additive}. */
  additive?: boolean
}

export const reconcileFieldValueChildren = async (
  tx: Tx,
  fieldRow: Pick<BlockData, 'id' | 'workspaceId'>,
  schema: AnyPropertySchema,
  encoded: unknown,
  {previous, additive = false}: ReconcileOptions = {},
): Promise<void> => {
  // Takes the ENCODED VALUE, not the contents, so the grain cannot be decided
  // by a caller: a scalar has exactly one content here by construction, which
  // is what lets the single-value branch below take a `string` rather than a
  // list it has to defend against being empty.
  const contents = await tx.propertyValueChildContents(schema, encoded, fieldRow.workspaceId)
  // §9 value set: bit-filtered, in `(order_key, id)` order — a nested marked
  // row under the field row is its own machinery, never a value candidate.
  const values = await fieldValueChildren(tx, fieldRow.id)
  if (memberCodecOf(schema.codec) === undefined) {
    await reconcileSingleValueChild(tx, fieldRow, schema, values, contents[0]!, additive)
    return
  }
  // Defence in depth: no additive caller passes a `previous`.
  const held = additive || previous === undefined || propertyCellValueRejection(schema, previous)
    ? [] : encodedPropertyValueToChildContents(schema, previous)
  const members = contents.map(row => row.content)
  let reconciled = reconciledLists.get(tx.meta)
  if (!reconciled) reconciledLists.set(tx.meta, reconciled = new Map())
  const holdsFrom = reconciled.get(fieldRow.id) ?? held
  await reconcileMemberValueChildren(tx, fieldRow, schema, values, members, {held, holdsFrom})
  reconciled.set(fieldRow.id, members)
}

// Per writing transaction: field row → the member contents its value rows were
// last reconciled to. A later reconcile in the same tx (the deferred pass after
// an eager write, or a second write) holds pending members against THAT list,
// not `previous`: rows it minted are already counted, so a copy the first write
// added is not read as a stored member a pending row lacks.
const reconciledLists = new WeakMap<Tx['meta'], Map<string, readonly string[]>>()

/** Mint one value child. `valueKey` is `content`'s `MemberKeys.content`, and
 *  `occurrence` counts the equal values before it — what its id derives from. */
export const createValueChild = (
  tx: Tx,
  fieldRow: Pick<BlockData, 'id' | 'workspaceId'>,
  proposed: ProposedValueChild,
  orderKey: string,
  {valueKey, occurrence}: {valueKey: string; occurrence: number},
): Promise<string> => mintPropertyChildRow(tx, {
  workspaceId: fieldRow.workspaceId,
  parentId: fieldRow.id,
  orderKey,
  ...proposed,
  references: tx.derivedReferencesFor(proposed.content),
}, {kind: 'value', occurrence, valueKey})

// A clear leaves the next populated peer readable. Replaying that clear during materialization must use the original row.
const clearedScalarRows = new WeakMap<Tx['meta'], Map<string, string>>()

const reconcileSingleValueChild = async (
  tx: Tx,
  fieldRow: Pick<BlockData, 'id' | 'workspaceId'>,
  schema: AnyPropertySchema,
  values: readonly BlockData[],
  proposed: ProposedValueChild,
  /** See {@link MaterializeOptions.additive}. */
  additive: boolean,
): Promise<void> => {
  // An additive call may only give an EMPTY value set its row. Nothing below
  // applies to a non-empty one, the fold included: every comparison there is
  // against `content`, the cell value the primary was just permitted to
  // disagree with, which would fold a row that is no duplicate of it (#1021).
  if (additive && values.length > 0) return
  const {content} = proposed
  const slot = {valueKey: memberKeysFor(schema).content(content), occurrence: 0}
  const clearedId = content === '' ? clearedScalarRows.get(tx.meta)?.get(fieldRow.id) : undefined
  const primary = (clearedId && values.find(row => row.id === clearedId && row.content === ''))
    || scalarValueRow(schema, values, content)
  if (!primary) {
    await createValueChild(tx, fieldRow, proposed, keyAtStart(values[0]?.orderKey ?? null), slot)
    return
  }
  if (content === '') {
    let cleared = clearedScalarRows.get(tx.meta)
    if (!cleared) clearedScalarRows.set(tx.meta, cleared = new Map())
    cleared.set(fieldRow.id, primary.id)
  } else {
    clearedScalarRows.get(tx.meta)?.delete(fieldRow.id)
  }
  let sameValue = primary.content === content
  if (!sameValue && !proposed.referenceTargetId) {
    try {
      sameValue = jsonValuesEqual(valueChildContentToEncoded(schema, primary), valueChildContentToEncoded(schema, proposed))
    } catch {
      // An unreadable primary is repaired by the requested spelling.
    }
  }
  if (!sameValue) await tx.update(primary.id, proposed)
  else if (proposed.referenceTargetId && proposed.referenceTargetId !== primary.referenceTargetId) {
    await tx.stampReferenceTarget(primary.id, proposed.referenceTargetId, false)
  }
  // Fold only EXACT duplicates of the projected cell value (concurrent
  // dual-writes of the same value); DIVERGENT siblings are a surfaced
  // conflict — from a merge or divergent concurrent write — and are kept as
  // peer values, not silently collapsed onto the winner.
  for (const duplicate of scalarDuplicates(values, primary, content)) {
    await collapseDuplicateValueChild(tx, primary.id, duplicate)
  }
}

export const freshSlots = (
  values: readonly BlockData[],
  count: number,
): string[] => {
  // `fieldValueChildren` returns `(order_key, id)` order, so the last row
  // carries the largest key.
  const anchor = values.at(-1)?.orderKey ?? null
  try {
    return keysBetween(anchor, null, count)
  } catch {
    return keysBetween(null, null, count)
  }
}

export const matchMemberValueChildren = (
  schema: AnyPropertySchema, values: readonly BlockData[], contents: readonly string[],
) => {
  // By VALUE, not raw text: a member a person spelled ` 1 ` projects to exactly
  // what the canonical text projects to, and matching on text alone reaps that
  // row — with its comments, its own properties and its history — to mint a
  // replacement for a value that never changed.
  const keys = memberKeysFor(schema)
  const keyByRow = new Map(values.map(value => [value.id, keys.row(value)]))

  // Occurrence by occurrence, so a list holding one member twice consumes two
  // rows and a shortened list drops the surplus one rather than the wrong one.
  const unused = new Map<string, BlockData[]>()
  for (const value of values) {
    const key = keyByRow.get(value.id)!.key
    const bucket = unused.get(key)
    if (bucket) bucket.push(value)
    else unused.set(key, [value])
  }
  const contentKeys = contents.map(keys.content)
  const kept = contentKeys.map(key => unused.get(key)?.shift())

  // Everything unmatched, in the order the value set was read, so replicas
  // agree on which of several equal rows survives.
  const keptRows = new Set(kept)
  const surplus = values.filter(value => !keptRows.has(value))

  return {kept, surplus, contentKeys, keyByRow}
}

/** Desired position → the pending row placed there, for each member a value row
 *  awaiting its reference target ({@link awaitsReferenceTarget}) may hold. Such
 *  a row is a member this device cannot read yet, so a member of `stored` (the
 *  list's contents before the write) that no readable row backs may be the one it holds, and a write that carries
 *  it forward adds nothing: a second row for it would list it twice once the
 *  name resolves. The write's ADDED copies are minted as usual. The LAST
 *  unmatched copies of a member take the hold: the matcher gives readable rows
 *  the first ones, so a reconcile after the one that minted a copy pairs the
 *  same rows with the same positions.
 *
 *  Which pending row holds which member is unknown, so they pair in order,
 *  pending rows in sibling order to held members in list order: a wrong pair
 *  only swaps two pending rows' positions. A held member with no pending row
 *  left (`undefined`) gets no row — the rows dropped it, and the projection
 *  drops it once nothing is pending. */
export const pendingRowsByPosition = (
  schema: AnyPropertySchema,
  values: readonly BlockData[],
  {kept, contentKeys, keyByRow}: ReturnType<typeof matchMemberValueChildren>,
  stored: readonly string[],
): Map<number, BlockData | undefined> => {
  const placed = new Map<number, BlockData | undefined>()
  const pending = values.filter(row => awaitsReferenceTarget(schema, row))
  if (pending.length === 0) return placed
  const keys = memberKeysFor(schema)
  const held = new Map<string, number>()
  for (const content of stored) {
    const key = keys.content(content)
    held.set(key, (held.get(key) ?? 0) + 1)
  }
  for (const {key} of keyByRow.values()) {
    const count = held.get(key)
    if (count !== undefined) held.set(key, count - 1)
  }
  const heldAt: number[] = []
  for (let i = contentKeys.length - 1; i >= 0; i--) {
    const key = contentKeys[i]!
    const count = held.get(key) ?? 0
    if (kept[i] !== undefined || count <= 0) continue
    held.set(key, count - 1)
    heldAt.unshift(i)
  }
  for (const i of heldAt) placed.set(i, pending.shift())
  return placed
}

/** Whether a removed member no readable row backs (`unbacked`) may be the one
 *  a pending value row holds. Which pending row, if any, holds it is unknown
 *  ({@link pendingRowsByPosition} only pairs them by position), so deleting one
 *  would be a guess, and keeping it brings the member back once its name
 *  resolves; the caller refuses the write instead.
 *
 *  A pending row's name does not resolve on this device, so it cannot hold a
 *  member whose block is here, live or tombstoned: only one this device has no
 *  row for. ACCEPTED: before the reference-target sweep stamps a device's
 *  older rows, a pending row can name a block that is here, and removing that
 *  member keeps its row. */
const removesMemberAPendingRowMayHold = async (
  tx: Tx,
  schema: AnyPropertySchema,
  values: readonly BlockData[],
  unbacked: readonly string[],
): Promise<boolean> => {
  if (!values.some(row => awaitsReferenceTarget(schema, row))) return false
  for (const content of unbacked) {
    const read = readRefValue(content, undefined)
    // Defence in depth: a member a cell encodes for a pending-capable list is id-form.
    if (read.kind !== 'id' || await tx.get(read.id) === null) return true
  }
  return false
}

/** Shown when a list write would remove a member a pending row may hold. */
const PENDING_MEMBER_REMOVAL_REFUSAL = 'A removed value may be one this device cannot read yet, because its page has not synced here. '
  + 'Delete its row in the outline, or delete the whole property.'

const reconcileMemberValueChildren = async (
  tx: Tx,
  fieldRow: Pick<BlockData, 'id' | 'workspaceId'>,
  schema: AnyPropertySchema,
  values: readonly BlockData[],
  contents: readonly string[],
  {held, holdsFrom}: {
    /** The contents of the members {@link ReconcileOptions.previous} held. */
    held: readonly string[]
    /** What pending rows are held against ({@link pendingRowsByPosition}): the
     *  list the rows were last reconciled to in this tx, else `held`. */
    holdsFrom: readonly string[]
  },
): Promise<void> => {
  const match = matchMemberValueChildren(schema, values, contents)
  const {kept, surplus, contentKeys, keyByRow} = match
  const pendingAt = pendingRowsByPosition(schema, values, match, holdsFrom)
  // Per member key: copies the previous cell held beyond those the new value keeps.
  const removed = new Map<string, number>()
  const keys = memberKeysFor(schema)
  for (const content of held) {
    const key = keys.content(content)
    removed.set(key, (removed.get(key) ?? 0) + 1)
  }
  for (const key of contentKeys) removed.set(key, (removed.get(key) ?? 0) - 1)
  // An unparseable or pending row is keyed by its own id, so it is never counted removed.
  // ACCEPTED: among equal rows, sibling order picks which one a removal takes;
  // nothing in the rows says which copy the writer saw.
  const removals: {row: BlockData; key: string}[] = []
  let keptUnnamed = false
  for (const row of surplus) {
    const {key} = keyByRow.get(row.id)!
    const left = removed.get(key) ?? 0
    if (left <= 0) {
      keptUnnamed = true
      continue
    }
    removed.set(key, left - 1)
    removals.push({row, key})
  }
  const unbacked = held.filter(content => (removed.get(keys.content(content)) ?? 0) > 0)
  if (await removesMemberAPendingRowMayHold(tx, schema, values, unbacked)) {
    throw new PropertyEditRefusedError('resolve-in-outline', PENDING_MEMBER_REMOVAL_REFUSAL)
  }
  for (const {row, key} of removals) {
    // A surplus row equal to a member we are keeping is one copy too many —
    // the match above consumed one row per member the cell asked for — and it
    // folds, relocating its user-authored sub-children under the survivor
    // instead of being tombstoned with it.
    const survivor = kept.find(k => k !== undefined && keyByRow.get(k.id)!.key === key)
    if (survivor) await collapseDuplicateValueChild(tx, survivor.id, row)
    else await deleteSubtreeAnnouncedInTx(tx, row.id)
  }
  if (keptUnnamed) await requestKeptMemberFold(tx, fieldRow, schema)

  // Members permute among the order-key SLOTS the value children already
  // occupy, so an unchanged list writes nothing (§5 invariant 1: idempotence). A
  // member added anywhere but the end therefore re-keys the members after it;
  // list properties here hold a handful of members, and the alternative —
  // allocating between neighbours — is a second ordering rule to keep correct
  // for a cost nothing has measured.
  //
  // DISTINCT slots: synced or imported rows can share an `order_key`, and a
  // tied pair cannot express an order at all — SQLite falls back to the id, so
  // a reorder completes and then projects back in the old order. Collapsing the
  // tie to one slot and topping up with fresh keys gives every member a key of
  // its own.
  //
  // A pending row placed at a member takes that member's slot like a matched
  // row, so a reorder around it holds once its name resolves.
  const rows = kept.map((row, i) => row ?? pendingAt.get(i))
  const freed = [...new Set(rows.filter(row => row !== undefined).map(row => row.orderKey))]
  const rowless = [...pendingAt.values()].filter(row => row === undefined).length
  const created = contents.length - rowless - freed.length
  // After every existing value row, so a fresh slot never lands on one already
  // taken. The generator REFUSES an anchor it cannot parse, and `tx.create`
  // validates no order key — so one hand-written or imported sibling under this
  // field row ('zzz', 'k-1', '') would otherwise throw out of the processor and
  // roll back the user's whole transaction, on every growth write to that
  // property, for as long as the row exists. Falling back to a fresh band keeps
  // the write working; `slots` is sorted, so the members stay in list order
  // either way, and only their position relative to the unparseable row moves.
  const fresh = created > 0 ? freshSlots(values, created) : []
  const slots = [...freed, ...fresh].sort()

  // A member's derived-id slot is its member key — the comparison above, so
  // two devices adding an equal member mint one row — and its occurrence
  // among equal members, so `[2, 2]` is two slots.
  const occurrences = new Map<string, number>()
  let slot = 0
  for (let i = 0; i < contents.length; i++) {
    const existing = rows[i]
    const memberKey = contentKeys[i]!
    const occurrence = occurrences.get(memberKey) ?? 0
    occurrences.set(memberKey, occurrence + 1)
    if (!existing && pendingAt.has(i)) continue
    const orderKey = slots[slot++]!
    if (!existing) {
      await createValueChild(tx, fieldRow, {content: contents[i]!}, orderKey, {valueKey: memberKey, occurrence})
      continue
    }
    // Content is deliberately NOT rewritten to the canonical spelling: the row
    // matched BY VALUE (or holds a value this device cannot read yet), so its
    // text already projects to what the cell asks for, and rewriting it would
    // edit text a person chose for no gain.
    if (existing.orderKey !== orderKey) {
      await tx.move(existing.id, {parentId: fieldRow.id, orderKey})
    }
  }
}

/** Move one row to the end of `parentId`'s children. */
const appendUnder = async (
  tx: Tx,
  child: BlockData,
  parentId: string,
  siblings: readonly BlockData[],
): Promise<void> => {
  const anchor = siblings.at(-1)?.orderKey ?? null
  await tx.move(child.id, {parentId, orderKey: keysBetween(anchor, null, 1)[0]!})
}

/** The survivor's own field row for the property `child` is a field row of,
 *  if `child` is one — where a fold puts it instead of making the survivor a
 *  second field row for that property. Recognized by the §9 predicate, not
 *  the bit alone: a `::` row whose target resolves to no definition is a user
 *  block, and two of them sharing a target are two blocks, never one to fold.
 *  Recognition is the tx-start registry, as at every tx site: rows of a
 *  definition this tx deletes or unpublishes still fold. ACCEPTED — staged
 *  rows cannot say whether it resolves at commit (a seed outlives its block). */
const survivorFieldRowFor = (
  tx: Tx,
  survivorChildren: readonly BlockData[],
  child: BlockData,
): BlockData | undefined => {
  const isDefinition = (fieldId: string): boolean => tx.isPropertyFieldDefinition(child.workspaceId, fieldId)
  if (!isPropertyFieldInstance(child, isDefinition)) return undefined
  const fieldId = getPropertyFieldTargetId(child)
  return survivorChildren.find(c =>
    isPropertyFieldInstance(c, isDefinition) && getPropertyFieldTargetId(c) === fieldId)
}

/** Move every child of `fromId` under `toId`, appended at the end — a field
 *  row the survivor already has one of for its property folding into that
 *  one instead (§9 flat recognition: a value row owns properties too). */
const relocateChildren = async (tx: Tx, fromId: string, toId: string): Promise<void> => {
  const movable = await tx.childrenOf(fromId, undefined)
  if (movable.length === 0) return
  // Grows with each row moved over, so a second field row for one property
  // folds into the first instead of landing beside it.
  const survivorChildren = [...await tx.childrenOf(toId, undefined)]
  const keys = keysBetween(survivorChildren.at(-1)?.orderKey ?? null, null, movable.length)
  for (let i = 0; i < movable.length; i++) {
    const child = movable[i]!
    const survivorOwn = survivorFieldRowFor(tx, survivorChildren, child)
    if (survivorOwn) {
      await collapseDuplicateFieldRow(tx, survivorOwn.id, child)
    } else {
      await tx.move(child.id, {parentId: toId, orderKey: keys[i]!})
      survivorChildren.push(child)
    }
  }
}

/** §9 dedup, VALUE-child form: the survivor is picked deterministically by
 *  `(order_key, id)` — arbitrary relative to content — so the loser may carry
 *  user-authored sub-children. Relocate those under the survivor BEFORE
 *  deleting; a bare subtree-delete would silently tombstone them, and a shallow
 *  delete would orphan them live under a tombstone. The loser may also be a
 *  block others link to (any block can be moved into a value list): it is
 *  announced as merged into the survivor, so its links follow as a merge's do.
 *  ACCEPTED: a fold made BY the merge-retarget processor (rewriting a ref-list
 *  that names both rows) is announced after it took its events, so links to
 *  that ref-list's folded row stay on the tombstone; closing it needs event
 *  re-dispatch in the commit pipeline.
 *
 *  WHETHER to fold is the caller's call, and it differs by grain: an
 *  equal-valued sibling is a redundant copy of ONE value to a scalar, and an
 *  occurrence to a list. */
export const collapseDuplicateValueChild = async (
  tx: Tx,
  survivorValueId: string,
  duplicate: BlockData,
): Promise<void> => {
  await relocateChildren(tx, duplicate.id, survivorValueId)
  await deleteSubtreeInTx(tx, duplicate.id)
  tx.emitEvent(CORE_BLOCK_MERGED_EVENT, {
    workspaceId: duplicate.workspaceId, fromId: duplicate.id, intoId: survivorValueId, aliasRewrites: [],
  })
}

/** §9 dedup, FIELD-row form: before deleting a duplicate field row, its
 *  values must not silently vanish.
 *
 *  ACCEPTED for a MULTI-VALUED property, where folding an equal member merges
 *  two rows that are arguably two occurrences: the rejected alternative, a
 *  per-caller fold policy, buys row identity at the cost of a second policy
 *  axis, and `mergeBlocksInTx` needs the fold either way (union-with-dedupe is
 *  a merge gesture's settled policy). Content converges; the loser's
 *  sub-children move to the survivor rather than vanishing.
 *
 *  A duplicate's value that MATCHES an existing survivor value folds into it
 *  (sub-children relocate), and one that does not is kept as a peer SIBLING
 *  value under the survivor field row — never nested under the winner as if it
 *  were an annotation, never dropped. What the CELL then reads is not this
 *  helper's to say and differs by grain: a scalar keeps the first parseable
 *  value, so a conflicting peer stays visible beside it, while a multi-valued
 *  one aggregates every parseable member, duplicates included
 *  (`childContentsToEncodedPropertyValue`). */
export const collapseDuplicateFieldRow = async (
  tx: Tx,
  survivorFieldRowId: string,
  duplicate: BlockData,
  /** See {@link MaterializeOptions.additive}. A fold here takes a member
   *  row away exactly as the reconciler's does, and it happens BEFORE the
   *  reconciler is handed the policy — so a caller that may not reap has to
   *  say so here too, or an arrival that duplicated an existing member is
   *  collapsed on the way past and the reconciler never sees the occurrence
   *  it was meant to preserve. */
  additive = false,
): Promise<void> => {
  const duplicateChildren = await tx.childrenOf(
    duplicate.id, undefined,
  )
  // The SAME comparison the member reconciler uses — see `MemberKeys` for what
  // a disagreement between the two costs. Resolves to raw-text matching for a
  // scalar, and for a field row whose definition does not resolve.
  const fieldId = getPropertyFieldTargetId(duplicate)
  const keys = memberKeysFor(fieldId === undefined
    ? null
    : tx.resolvePropertyFieldSchema(duplicate.workspaceId, fieldId))
  for (const child of duplicateChildren) {
    const survivorChildren = await tx.childrenOf(
      survivorFieldRowId, undefined,
    )
    // §9 selection discipline: a duplicate's own MARKED children are its
    // field rows (its own properties' machinery), never value candidates —
    // routing one through value folding would nest machinery under the
    // survivor's value or surface it as a peer value. Fold field rows as
    // field rows, recursively: into the survivor's own field row for the
    // same fieldId when one exists, else move over intact (it stays a
    // recognized field row of the survivor — content-intrinsic, move-proof).
    if (child.isFieldForm === true) {
      const survivorOwn = survivorFieldRowFor(tx, survivorChildren, child)
      if (survivorOwn) {
        await collapseDuplicateFieldRow(tx, survivorOwn.id, child, additive)
      } else {
        await appendUnder(tx, child, survivorFieldRowId, survivorChildren)
      }
      continue
    }
    const survivorValues = survivorChildren.filter(isFieldValueChild)
    const match = additive
      ? undefined
      : survivorValues.find(v => keys.row(v).key === keys.row(child).key)
    if (match) {
      await collapseDuplicateValueChild(tx, match.id, child)
    } else {
      await appendUnder(tx, child, survivorFieldRowId, survivorChildren)
    }
  }
  await deleteSubtreeInTx(tx, duplicate.id)
}

// ─── processors ───────────────────────────────────────────────────────────

export const MATERIALIZE_PROPERTY_CHILDREN_PROCESSOR = defineSameTxProcessor({
  name: MATERIALIZE_PROPERTY_CHILDREN_PROCESSOR_NAME,
  // `deleted` alongside `properties` so a REVIVAL re-materializes even when the
  // bag did not change (`materializeChangedRows`) — the bag is what
  // this direction reads, but liveness is what takes the children away. Same
  // reason `core.aliasClaimRederive` watches it. Rows going the other way match
  // too: materializing nothing themselves, they lead to an owner deleted and
  // restored in the same tx.
  watches: {kind: 'field', table: 'blocks', fields: ['properties', 'deleted']},
  // Issue #402: re-runs over rows dirtied after it ran, so (a) a plugin's
  // raw bag write (merge retarget) grows/updates its backing children in
  // the same tx, and (b) a row that STOPPED being a field row this tx
  // (derive cleared the stamp after this processor's stale-column
  // ancestry read skipped it) still gets its bag materialized. The
  // definition-change processor's cell re-keys are settledWrites and never
  // reach this re-run — see MIGRATE_PROPERTY_DEFINITION_PROCESSOR.
  rerunOnDirtyRows: true,
  apply: async (event, ctx) => {
    // Workspace flip gate (§6): one predicate, checked once — a tx pins a
    // single workspace, and un-flipped workspaces are fully dormant.
    if (!(await ctx.tx.isPropertyChildBackedWorkspace(event.workspaceId))) return
    // Revival reads the tx's write log through `ctx`, never this event: on the
    // re-run pass the event holds only rows dirtied since the first, with a
    // merged `before`.
    await materializeChangedRows(ctx.tx, event.changedRows, {
      ...lookupsFor(ctx, event.workspaceId), editedCells: cellEdits.get(ctx.tx.meta),
    }, ctx)
  },
})

export const PROJECT_PROPERTY_CHILDREN_PROCESSOR = defineSameTxProcessor({
  name: PROJECT_PROPERTY_CHILDREN_PROCESSOR_NAME,
  // `isFieldForm` is watched: projection's classification
  // and value-set both read the bit, so a bit-only change (arrival repair,
  // the catch-up sweep stamping existing marked rows) must re-project; bulk
  // repair paths that write the bit raw enqueue projection explicitly.
  watches: {kind: 'field', table: 'blocks', fields: ['content', 'referenceTargetId', 'isFieldForm', 'parentId', 'orderKey', 'deleted']},
  // Issue #402: a plugin rewriting field/value-row content after this
  // ran (merge retarget on a value child or on a definition's field
  // rows, alias reverse-sync turning a child into `::((fieldId))`,
  // deleted-ref inlining) re-projects the owner's cell here instead of
  // leaving it keyed to pre-rewrite children.
  rerunOnDirtyRows: true,
  // settledWrites: the cell this processor writes is a DERIVED READ
  // SURFACE over the children (§5's one-direction rule) — nothing may
  // re-derive truth from it. Concretely, the projection is lossy on
  // purpose: an unparseable value child unsets the cell key while the
  // rows stay visible/fixable (§9), and a re-run MATERIALIZE reading
  // that unset as a user's key deletion would tombstone the very rows
  // the rule preserves. MATERIALIZE stays unsettled by the same logic
  // in reverse: its child writes ARE truth, and pass-two DERIVE needs
  // to see them to stamp fresh value children.
  settledWrites: true,
  apply: async (event, ctx) => {
    if (!(await ctx.tx.isPropertyChildBackedWorkspace(event.workspaceId))) return
    // Both sides of a move: the old parent loses the key, the new parent
    // gains it (§9 reparent semantics).
    const rowStates: (ProjectableRow | null)[] =
      event.changedRows.flatMap(row => [row.before, row.after])
    for (const row of event.changedRows) {
      // A row back from a tombstone is an OWNER back too, and the field rows
      // under it need not have changed in this tx: sync-apply skips the
      // parent-liveness trigger, so a peer's edit can sit live under the
      // tombstone. Its cell is the pre-delete one, and post-flip the children
      // win (§5) — which only happens if those field rows are reprojected.
      if (row.before?.deleted !== true || row.after === null || row.after.deleted) continue
      for (const child of await ctx.tx.childrenOf(row.after.id, undefined)) {
        if (child.isFieldForm === true) rowStates.push(child)
      }
      // A field row this tx deleted under the live owner is the children's
      // word, which MATERIALIZE's revival leaves to this pass (`revivalCandidates`'
      // `deletedOnItsOwn`). One the tx first revived (an eager write on the
      // revived owner) is dead → dead net, so no field diff carries it here.
      for (const child of await ctx.tx.deletedChildrenOf(row.after.id)) {
        if (child.isFieldForm === true && await ctx.parentLivenessWhenTombstoned(child.id) === 'live') {
          rowStates.push(child)
        }
      }
    }
    await reprojectOwnersForRowStates(
      ctx.tx,
      rowStates,
      lookupsFor(ctx, event.workspaceId),
      // Authoritative: this processor's writes ARE settled, which is what
      // makes the lossy unset safe here and nowhere else.
      'full',
      {
        isUserWrite: ctx.hasUserWrite,
        departed: event.changedRows.flatMap(row => row.before === null ? [] : [row.before]),
      },
    )
  },
})

export const PROPERTY_VALUES_RESOLVED_EVENT = 'core.propertyValuesResolved' as const

interface ResolvedPropertyValuesEvent {workspaceId: string; valueIds: readonly string[]}

declare module '../api/sameTxProcessor' {
  interface SameTxEventRegistry {
    'core.propertyValuesResolved': ResolvedPropertyValuesEvent
  }
}

/** A reference target can become available after its value row was written;
 * project that value without rewriting its source content. */
export const PROJECT_RESOLVED_PROPERTY_VALUES_PROCESSOR = defineSameTxProcessor({
  name: 'core.projectResolvedPropertyValues',
  watches: {kind: 'event', events: [PROPERTY_VALUES_RESOLVED_EVENT]},
  settledWrites: true,
  apply: async (event, ctx) => {
    const rows: ProjectableRow[] = []
    for (const resolved of event.emittedEvents) {
      for (const id of (resolved.payload as ResolvedPropertyValuesEvent).valueIds) {
        const row = await ctx.tx.get(id)
        if (!row || row.deleted) continue
        if (row.referenceTargetId == null) {
          const derived = await deriveReferenceColumns(row.content, row.workspaceId, sameTxReferenceTargetLookups(ctx.tx))
          if (derived.targetId && !derived.isFieldForm) await ctx.tx.stampReferenceTarget(id, derived.targetId, false)
        }
        rows.push(row)
      }
    }
    if (!(await ctx.tx.isPropertyChildBackedWorkspace(event.workspaceId))) return
    await reprojectOwnersForRowStates(ctx.tx, rows, lookupsFor(ctx, event.workspaceId), 'full')
  },
})

// Per writing transaction. A paste may address the same cell twice through
// two columns. Once a row edit supersedes the eager bag write, the deferred
// materializer must leave that pair to projection. Eager typed writes still
// reconcile normally, including a later paste into the same cell.
const cellEdits = new WeakMap<Tx['meta'], AffectedOwners>()
const REPROJECT_CELL_EVENT = 'core.reprojectPropertyCell'

export const hasPendingCellProjection = (tx: Tx, ownerId: string, fieldId: string): boolean =>
  cellEdits.get(tx.meta)?.get(ownerId)?.fields.has(fieldId) === true

// Per writing transaction: cells a list write left short of the member rows it
// kept ({@link requestKeptMemberFold}). Separate from `cellEdits` because these
// cells stay the cell writer's to materialize; only the projection follows.
const keptMemberFolds = new WeakMap<Tx['meta'], AffectedOwners>()

const registerCellProjection = (
  tx: Tx, registry: WeakMap<Tx['meta'], AffectedOwners>, workspaceId: string,
  ownerId: string, fieldId: string, schema: AnyPropertySchema, userEdited: boolean,
): void => {
  let owners = registry.get(tx.meta)
  if (!owners) {
    tx.emitEvent(REPROJECT_CELL_EVENT, undefined, workspaceId)
    owners = new Map()
    registry.set(tx.meta, owners)
  }
  let edited = owners.get(ownerId)
  if (!edited) owners.set(ownerId, edited = {fields: new Map(), departed: new Map(), userEdited})
  edited.fields.set(fieldId, schema)
}

export const requestCellProjection = (
  tx: Tx, owner: BlockData, fieldId: string, schema: AnyPropertySchema,
): void => {
  // Only user edit gestures register a cell, so a cell this pass changes is
  // stamped. Defence in depth: the edited value row is itself a user write, so
  // the ordinary projection has already stamped the owner.
  registerCellProjection(tx, cellEdits, owner.workspaceId, owner.id, fieldId, schema, true)
}

/** A list write keeps every member row its previous cell did not hold
 *  ({@link ReconcileOptions.previous}), so the cell it writes can name fewer
 *  members than its rows do. The cell is re-projected once the tx settles —
 *  after the writer's own bag write, which would overwrite an earlier one, and
 *  whether or not the reconcile wrote a row that PROJECT watches. */
const requestKeptMemberFold = async (
  tx: Tx, fieldRow: Pick<BlockData, 'id' | 'workspaceId'>, schema: AnyPropertySchema,
): Promise<void> => {
  const row = await tx.get(fieldRow.id)
  if (!row?.parentId || !row.referenceTargetId) return
  registerCellProjection(tx, keptMemberFolds, fieldRow.workspaceId, row.parentId, row.referenceTargetId, schema, false)
}

/** A pending bag key can be cleared without a source-row change, and a list
 *  write can keep member rows its cell does not name. Only cells registered by
 *  a checked row edit or such a list write participate in settled projection. */
export const REPROJECT_CELL_PROCESSOR = defineSameTxProcessor({
  name: REPROJECT_CELL_EVENT,
  watches: {kind: 'event', events: [REPROJECT_CELL_EVENT]},
  settledWrites: true,
  apply: async (_event, ctx) => {
    for (const registry of [cellEdits, keptMemberFolds]) {
      for (const [ownerId, edited] of registry.get(ctx.tx.meta) ?? []) {
        await reprojectOwner(ctx.tx, ownerId, edited, 'full')
      }
    }
  },
})
