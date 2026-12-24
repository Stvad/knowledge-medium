import {
  CORE_BLOCK_MERGED_EVENT,
  MergeIntoDescendantError,
  memberCodecOf,
  type AnyPropertySchema,
  type BlockData,
  type BlockMergeAliasRewrite,
  type Tx,
} from '@/data/api'
import { storedPropertyValue } from './rowProperty'
import { keysBetween } from './orderKey'
import {
  fieldRowValues,
  getPropertyFieldTargetId,
  propertyCellValueRejection,
} from './propertyChildren'
import {
  collapseDuplicateFieldRow,
  materializePropertyChildrenForExistingRow,
  projectFieldRowValues,
  projectFieldValue,
} from './internals/propertyChildrenProcessor'
import { jsonValuesEqual } from './internals/jsonCanonical'
import { mergeProperties } from './mergeProperties'
import { blockTypeLabelProp } from './properties'

export type ContentStrategy = 'concat' | 'keepTarget' | { separator: string }

export type MergePropertiesStrategy = (
  intoProps: Record<string, unknown>,
  fromProps: Record<string, unknown>,
) => Record<string, unknown>

export type AliasRewrite = BlockMergeAliasRewrite

export interface MergeBlocksInTxArgs {
  into: BlockData
  from: BlockData
  contentStrategy?: ContentStrategy
  mergeProperties?: MergePropertiesStrategy
  aliasRewrites?: readonly AliasRewrite[]
}

export interface FoldBlocksInTxArgs extends Omit<MergeBlocksInTxArgs, 'from'> {
  /** Folded in order, ids deduped. `mergeProperties` is applied cumulatively —
   *  each source merges into the bag the previous ones produced, not into
   *  `into`'s original. `aliasRewrites` is fold-wide and source-agnostic: the
   *  same set rides every emitted merge event, so a rewrite is applied once per
   *  source regardless of which one held the alias. */
  froms: readonly BlockData[]
}

export const computeMergedContent = (
  intoContent: string,
  fromContent: string,
  strategy: ContentStrategy,
): string => {
  if (strategy === 'concat') return intoContent + fromContent
  if (strategy === 'keepTarget') {
    return intoContent.length > 0 ? intoContent : fromContent
  }
  return intoContent + strategy.separator + fromContent
}

/** A type has ONE name: the survivor's `content` is the page title `[[name]]`
 *  resolves to, and `block-type:label` is that same name spelled again.
 *
 *  The fold picks content by the caller's `contentStrategy` but unions
 *  properties name-agnostically, so a source's label rides onto a survivor that
 *  kept its own text and the survivor ends up with two names. The strategy is
 *  the explicit answer to which text survives, so the label follows content.
 *
 *  Left alone when the merged content is blank — `blockTypeTypeify` then adopts
 *  the label as the name and writes it into `content`, reaching the same
 *  invariant from the other side. */
const withTypeLabelFollowingContent = (
  properties: Record<string, unknown>,
  content: string,
): Record<string, unknown> => {
  const raw = properties[blockTypeLabelProp.name]
  const label = typeof raw === 'string' ? raw.trim() : ''
  const name = content.trim()
  if (label === '' || name === '' || label === name) return properties
  return {...properties, [blockTypeLabelProp.name]: blockTypeLabelProp.codec.encode(name)}
}

/** The members of `list` that `held` does not have. Empty unless `list` is one. */
const membersMissingFrom = (held: unknown, list: unknown): unknown[] => {
  if (!Array.isArray(list)) return []
  const has = Array.isArray(held) ? held as unknown[] : []
  return (list as unknown[]).filter(member => !has.some(other => jsonValuesEqual(other, member)))
}

/** Fold one block into another. Thin wrapper — see `foldBlocksInTx`. */
export const mergeBlocksInTx = async (
  tx: Tx,
  {into, from, ...rest}: MergeBlocksInTxArgs,
): Promise<void> => foldBlocksInTx(tx, {into, froms: [from], ...rest})

/** Fold N blocks into one survivor, in a single transaction.
 *
 *  N sources rather than N calls because the survivor's property write has to
 *  come after EVERY source is released. Aliases are unique per workspace, so a
 *  bag carrying a name a not-yet-folded source still claims trips the
 *  uniqueness trigger and rolls back the whole transaction — which is how
 *  folding duplicates one at a time dead-ends, identically, on every retry.
 *
 *  Releasing by DELETING the sources rather than clearing their alias bags is
 *  also load-bearing: a delete drops their `block_aliases` rows while leaving
 *  the stored bag alone, so `references.renameBacklinks` — which reads the
 *  property diff — sees no release and leaves `[[Name]]` spans for the merge
 *  event to retarget. Clearing the bags instead reads as a rename with no
 *  replacement. */
export const foldBlocksInTx = async (
  tx: Tx,
  {
    into,
    froms,
    contentStrategy = 'concat',
    mergeProperties: mergeProps = mergeProperties,
    aliasRewrites = [],
  }: FoldBlocksInTxArgs,
): Promise<void> => {
  // Both grow as each source's visible children are re-homed, and both are
  // load-bearing. The anchor: a second source appended against the pre-fold
  // position interleaves with the first's children. The id set: it is what
  // `scanIntoChildren` treats as "already visible", and a re-homed child
  // missing from it gets read as a candidate field row on the strength of a
  // bare `referenceTargetId`, which any whole-block reference carries.
  const intoVisible = await tx.childrenOf(into.id, undefined, {propertyChildren: 'none'})
  const intoChildIds = new Set(intoVisible.map(child => child.id))
  let lastVisibleOrderKey: string | null = intoVisible.at(-1)?.orderKey ?? null

  // Accumulated across sources and written ONCE at the end — see the docblock.
  let mergedProperties = into.properties
  let mergedContent = into.content
  const folded: BlockData[] = []

  // Members the merge added to a list from a source holding them in its cell
  // alone, by property name. No row says them until the final write
  // materializes the merged bag, so a projection from rows has to add them.
  const rowlessMembers = new Map<string, unknown[]>()

  const intoFieldByFieldId = new Map<string, BlockData>()
  let intoAnchor: string | null = null
  /** Fold the child-derived value of each contributed key into `mergedProperties`
   *  — see the call site for why the source's own cell cannot be trusted for
   *  these keys. Child-backed properties are owned by their ROWS (§5's
   *  one-direction rule), so the rows are what the merged cell must say. */
  const projectContributedKeys = async (
    contributed: readonly BlockData[],
  ): Promise<void> => {
    const fieldIds = new Set<string>()
    for (const row of contributed) {
      const fieldId = getPropertyFieldTargetId(row)
      if (fieldId !== undefined) fieldIds.add(fieldId)
    }
    if (fieldIds.size === 0) return
    const children = await tx.childrenOf(into.id, undefined)
    const isFieldDefinition = (fieldId: string): boolean =>
      tx.isPropertyFieldDefinition(into.workspaceId, fieldId)
    for (const fieldId of fieldIds) {
      const schema = tx.resolvePropertyFieldSchema(into.workspaceId, fieldId)
      if (schema === null) continue
      const perFieldRow = await fieldRowValues(tx, children, fieldId, isFieldDefinition)
      if (perFieldRow === null) continue
      // The merge writes `into`'s bag, so a list member `into`'s own cell held
      // that a pending row may stand for stays: dropping it is a removal the
      // merge never asked for, which the write refuses. A pending member only
      // `from` held still drops until it stamps: MATERIALIZE cannot yet match a
      // moved pending row to it, so holding it mints a duplicate row (#1940).
      const intoStored = storedPropertyValue(into.properties, schema.name)
      // Defence in depth: a list codec refuses an absent cell; a scalar's pending
      // row holds the merged value below, not `into`'s absent one.
      const projected = intoStored !== undefined && propertyCellValueRejection(schema, intoStored) === null
        ? projectFieldValue(schema, perFieldRow, intoStored)
        : projectFieldRowValues(schema, perFieldRow, storedPropertyValue(mergedProperties, schema.name))
      // `undefined` = nothing under the rows parses. Leave the merged bag's own
      // answer alone rather than unsetting: §9's unset is PROJECT's call to
      // make on a settled write, not a merge's.
      if (projected !== undefined) {
        mergedProperties = {...mergedProperties, [schema.name]: memberCodecOf(schema.codec) === undefined
          ? projected
          : [...projected as unknown[], ...membersMissingFrom(projected, rowlessMembers.get(schema.name))]}
      }
    }
  }

  const scanIntoChildren = async (): Promise<void> => {
    intoFieldByFieldId.clear()
    intoAnchor = null
    for (const child of await tx.childrenOf(into.id, undefined)) {
      intoAnchor = child.orderKey
      if (intoChildIds.has(child.id)) continue
      const fieldId = getPropertyFieldTargetId(child)
      if (fieldId !== undefined && !intoFieldByFieldId.has(fieldId)) {
        intoFieldByFieldId.set(fieldId, child)
      }
    }
  }

  for (const from of froms) {
    // A repeated id re-enters the body against the caller's PRE-LOOP snapshot,
    // so `from.deleted` below still reads false and cannot catch it: the fold
    // would merge its properties and concatenate its content a second time and
    // emit two merge events for one block.
    if (folded.some(done => done.id === from.id)) continue

    // Merging a block into itself would tombstone it (delete), double its
    // content (read-after-delete via requireExisting), and orphan its children
    // under the tombstone. Treat self-merge as a no-op.
    if (into.id === from.id) continue

    // Merging an already-tombstoned block is a retry of a merge that
    // already happened (e.g. the alias-collision "Merge into…" flow
    // re-firing, #188) — treat it as a no-op like self-merge. Without
    // this, the degenerate all-writes-elide case (tombstone delete
    // no-ops, content/properties update elides when `from` was empty)
    // reached emitEvent with no prior write in the tx and aborted with
    // WorkspaceNotPinnedError. Found by repoMutators.fuzz.
    if (from.deleted) continue

    // Merging `from` into one of its own descendants can never succeed: the
    // child re-homing below would move an ancestor of `into` under `into` and
    // trip `tx.move`'s cycle guard mid-fold (clean rollback, raw CycleError).
    // The alias-collision "Merge into…" button drives exactly this direction
    // when an aliased ancestor page is renamed onto a descendant page's alias,
    // so retries fail identically and the button gets stuck (#188). Pre-check
    // with the same ancestry walk the cycle guard uses and surface a typed,
    // user-actionable precondition error up front instead.
    if (await tx.isDescendantOf(into.id, from.id)) {
      throw new MergeIntoDescendantError(into.id, from.id)
    }

    // Re-parent only `from`'s regular (visible, non property-field) children
    // under `into` — the VISIBLE view (opt into `propertyChildren`).
    // Property-field children are derived from the property bag and must NOT
    // be carried over: the merged bag written to `into` below re-materializes
    // the correct field/value children for `into` (docs/properties-as-blocks-migration.html §9).
    const fromChildren = await tx.childrenOf(from.id, undefined, {propertyChildren: 'none'})
    if (fromChildren.length > 0) {
      const keys = keysBetween(lastVisibleOrderKey, null, fromChildren.length)
      for (let i = 0; i < fromChildren.length; i++) {
        await tx.move(fromChildren[i].id, {parentId: into.id, orderKey: keys[i]})
        intoChildIds.add(fromChildren[i].id)
        lastVisibleOrderKey = keys[i]
      }
    }

    // Folds `from`'s property-field children into `into`'s via
    // `collapseDuplicateFieldRow`. A divergent `from` value stays a peer
    // SIBLING under the survivor field row, and nothing clears a derived stamp
    // on it — §9 recognition needs the `::` bit, which a value row never
    // carries wherever it is moved.
    //
    // `into` as it stands BEFORE this source folds in — what the pre-backfill
    // catch-up below judges against. Against the post-merge bag every
    // source-only key looks like one `into` already held, so the catch-up mints
    // a field row for it and the adopt branch collapses the source's real row
    // into that fresh one: recreated, not moved (#23).
    const intoBefore: BlockData = {...into, properties: mergedProperties}
    mergedProperties = mergeProps(mergedProperties, from.properties)
    const fromPropertyChildren = (await tx.childrenOf(
      from.id, undefined,
    )).filter(child => !fromChildren.some(visible => visible.id === child.id))
    const rowBacked = new Set(fromPropertyChildren.map(row => {
      const fieldId = getPropertyFieldTargetId(row)
      return fieldId === undefined ? undefined : tx.resolvePropertyFieldSchema(into.workspaceId, fieldId)?.name
    }))
    for (const name of Object.keys(from.properties)) {
      if (rowBacked.has(name)) continue
      const added = membersMissingFrom(
        storedPropertyValue(intoBefore.properties, name), storedPropertyValue(mergedProperties, name))
      if (added.length > 0) rowlessMembers.set(name, [...rowlessMembers.get(name) ?? [], ...added])
    }
    // Built the SAME raw-minus-visible way as `fromPropertyChildren`, so a row
    // counts as a field row only where the canonical exclusion hid it — which
    // carries definition-ness AND the `::` bit. Reading `referenceTargetId` off
    // raw children instead matches ANY whole-block ref, and
    // `collapseDuplicateFieldRow` then relocates `from`'s values under that
    // unrelated block.
    //
    // `intoAnchor` still walks EVERY raw child: it is the placement anchor for
    // an adopted row and wants the last physical sibling, hidden or not.
    // Re-scanned per source so a later source collapses into an earlier one's
    // adopted rows.
    await scanIntoChildren()

    // Materialize `into`'s own field row for a key BOTH blocks hold before the
    // adopt loop below — after adoption `into` has a row and this no longer
    // fires. Without it, target-wins makes the merged bag a no-op for that key,
    // so PROJECT rebuilds the cell from `from`'s row and the target's value is
    // silently lost.
    //
    // Deliberately NOT flip-gated (km-g5ev), unlike the other property-child
    // writers: recognition is content-derived, so gating leaves the SOURCE's
    // value as `into`'s only value row, which projection publishes over the
    // target's at the first touch past the flip.
    //
    // The `has(fieldId)` clause is defence in depth — deleting it fails no test
    // today.
    const pendingByName = new Map<string, AnyPropertySchema & {fieldId: string}>()
    for (const fromField of fromPropertyChildren) {
      const fieldId = getPropertyFieldTargetId(fromField)
      if (fieldId === undefined || intoFieldByFieldId.has(fieldId)) continue
      const schema = tx.resolvePropertyFieldSchema(into.workspaceId, fieldId)
      if (schema === null || !Object.hasOwn(intoBefore.properties, schema.name)) continue
      pendingByName.set(schema.name, {...schema, fieldId})
    }
    if (pendingByName.size > 0) {
      await materializePropertyChildrenForExistingRow(
        tx,
        intoBefore,
        // The names this call is about, resolved by the fieldId they came from —
        // narrower than a workspace resolver by construction, so it cannot
        // materialize a key the merge did not ask for.
        {resolveNameSchema: name => pendingByName.get(name)},
        [...pendingByName.keys()],
      )
      await scanIntoChildren()
    }
    for (const fromField of fromPropertyChildren) {
      const fieldId = getPropertyFieldTargetId(fromField)
      const intoField = fieldId !== undefined ? intoFieldByFieldId.get(fieldId) : undefined
      if (intoField) {
        // Merges into `into`'s existing field row for this property, deleting
        // `fromField` and preserving every `from` value (folded or nested). When
        // the merged bag drops a key `into` HAD, the `properties` write below is
        // a real change for it, so MATERIALIZE reconciles `into`'s own children
        // away — no special handling needed here.
        await collapseDuplicateFieldRow(tx, intoField.id, fromField)
        continue
      }
      // `into` lacks this field, so there is nothing to dedupe against — move
      // the row over intact. A merge RELOCATES and never reaps: the only rows it
      // may tombstone are husks something emptied first (`collapseDuplicateFieldRow`
      // above, `from` itself below), and a field row carries user-authored
      // descendants at any depth.
      //
      // Deliberate consequence: a `mergeProperties` strategy that drops a key
      // whose rows survive does NOT remove the property — PROJECT re-derives it
      // from the moved row. Child-backed properties are owned by their rows
      // (§5's one-direction rule), so dropping the key is not a way to delete
      // one; a strategy that means it has to remove the rows itself, knowing
      // what is nested under them (#728).
      const [key] = keysBetween(intoAnchor, null, 1)
      await tx.move(fromField.id, {parentId: into.id, orderKey: key})
      intoAnchor = key
      if (fieldId !== undefined) intoFieldByFieldId.set(fieldId, fromField)
    }

    // Re-derive the merged CELL for every key this source contributed rows for,
    // from the rows themselves. The source CELL can be STALE against them: a
    // synced arrival lands under a field row without passing through `repo.tx`,
    // so nothing reprojected the owner, and the bag `mergeProps` just built
    // from that cell is missing the arrival. MATERIALIZE runs BEFORE PROJECT,
    // so it would read the arrival as surplus and tombstone it — and a merge
    // RELOCATES, never reaps, least of all a member it never observed.
    //
    // Projecting here rather than leaving it to PROJECT is what puts the right
    // answer in front of MATERIALIZE, and it is the same answer: the three
    // functions below ARE the projection, shared rather than restated. It does
    // not invert `mergeProperties`' target-wins rule — post-collapse the
    // target's own value is the primary one, so a scalar's first-parseable IS
    // the target's, and for a list a union is what the strategy does anyway.
    await projectContributedKeys(fromPropertyChildren)

    mergedContent = computeMergedContent(mergedContent, from.content, contentStrategy)
    // Delete before the survivor's write so aliases held by `from` are released
    // before they are added to `into`. `from`'s children have all been re-homed
    // (visible ones above, property ones just now), so nothing is stranded live
    // under the tombstone.
    await tx.delete(from.id)
    folded.push(from)
  }

  // Every source was a no-op (self-merge or already tombstoned). Defence in
  // depth: the update below is a no-change write that elides and events are
  // per-source, so deleting this fails nothing today. It keeps "a no-op merge
  // writes nothing" a property of the control flow rather than of
  // write-elision.
  if (folded.length === 0) return

  await tx.update(into.id, {
    content: mergedContent,
    properties: withTypeLabelFollowingContent(mergedProperties, mergedContent),
  })

  for (const from of folded) {
    tx.emitEvent(CORE_BLOCK_MERGED_EVENT, {
      workspaceId: from.workspaceId,
      fromId: from.id,
      intoId: into.id,
      aliasRewrites: [...aliasRewrites],
    })
  }
}
