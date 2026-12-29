/**
 * Same-tx property-definition CHANGE — rename and codec-TYPE
 * (docs/properties-as-blocks-migration.html §7/§9).
 *
 * Editing a definition re-keys and re-encodes every consuming parent's cell
 * ATOMICALLY in the tx that edits the definition block, so the edit and its
 * fan-out land as ONE undoable step on the client that made it. Every other
 * client receives the finished rows by sync and does nothing. Nothing here is a
 * data migration: it writes only what the user's own edit implies, in the
 * user's own transaction, and is therefore not a one-shot pass — no claim, no
 * per-device baseline, no undo clearing (#1013).
 *
 * ── Three facts make this subtle ──
 *
 * 1. The registry snapshot the processor resolves against is frozen at TX START
 *    (`SameTxCtx`), so it still maps the OLD name to this definition and still
 *    carries the OLD codec. Both sides come from the definition block's own
 *    before/after instead: the name via `parsePropertyDefinitionMetadata`, the
 *    codec via `tryBuildSchema` over the staged row and `ctx.valuePresets` —
 *    which builds from the row plus the preset map and consults no registry.
 *    The registry is still what RECOGNIZES a field row (`reference_target_id`
 *    -> definition) and what says which definition owns a name, and both of
 *    those are answers about tx-start state, which is what they should be.
 *
 * 2. Because the registry is stale in-tx, `MATERIALIZE_PROPERTY_CHILDREN` would
 *    still resolve the DROPPED old name to this definition and take its
 *    `encoded === undefined` DELETE branch — tombstoning the very field rows
 *    this pass must keep. We dodge it by ORDERING: this processor runs LAST in
 *    `KERNEL_SAME_TX_PROCESSORS`, after MATERIALIZE/PROJECT, so the writes it
 *    makes are never re-seen by MATERIALIZE in the same single pass. (A later
 *    tx sees a rebuilt registry where the old name resolves to nothing, so no
 *    delete.) A test asserts field rows SURVIVE.
 *
 * 3. Value children are re-encoded when the codec's INPUTS changed — the
 *    definition row's preset id and preset config, NOT the built codec's type
 *    string, which cannot tell `optional-string` from `string`
 *    (`codecInputsChanged`). `convertValueChildContent` owns which reading of
 *    a value child wins. Whether the edit TAKES A VALUE AWAY is a separate
 *    question, `valuesLostBy`'s, at cell grain — rows that re-spell to the
 *    same text fold into one, and a narrowing to a scalar keeps only the
 *    first that parses, neither of which is a row failing to convert. Either
 *    way the transaction is REFUSED — §9's "N values can't convert" is
 *    user-visible here as the reason the change did not happen, which is the
 *    only form of it that keeps the value. A value already unreadable before
 *    the edit blocks nothing: the cell never held it.
 *
 * ── The accepted residuals ──
 *
 * Ways a consumer is left in the old encoding, all of them the same shape — a
 * change this processor is not present for. The first three are repaired by
 * the content-driven reconcile that compares a cell against its field rows
 * (#389 item 8), the only thing that can see such a row; the fourth is not,
 * and says why:
 *
 *  - a device offline across the change, holding a block whose value row it
 *    edited under the old codec. This runs on the initiating client only,
 *    which is already the answer for renames.
 *  - a value preset whose `build` starts returning a different codec under the
 *    same preset id: no row edit at all, so nothing fires. Already a
 *    frozen-identity violation (`seedIdentityLedger.ts`, #797). Caught where it
 *    is DONE instead: the ledger's test for a code-owned core, and for a core a
 *    runtime extension registers, the install-time refusal in
 *    `@/plugins/agent-runtime/presetIdentity` (#1022) — which sees the change
 *    only while the core it replaces is registered on that device, so an
 *    extension re-installed while not running still lands here.
 *  - a re-type in a workspace with no field rows yet, which fans nothing out
 *    and is remembered by nothing for after the flip. The flip skips any key
 *    whose cell will not decode under the current codec and reports the block,
 *    so its own per-key report is the surface for this one.
 *  - a duplicate field row ARRIVING after the change, carrying a value row the
 *    other device wrote under the old codec. The rows this pass converted and
 *    the one that arrives now spell the same value differently, so the union
 *    that folds duplicates no longer folds them and the cell gains a member.
 *    Not reachable by the reconcile above, which compares a cell against its
 *    field rows and finds them in agreement. Arrival order is not the
 *    initiator's to control, so this is accepted rather than guarded: the
 *    alternative is keeping the arriving row's spelling, which is the #1055
 *    bug this pass exists to fix.
 *
 * Ordinary re-encodings walk field rows. A semantic scalar conversion also
 * visits owners holding the old encoding directly in their property bag.
 */

import {
  defineSameTxProcessor,
  memberCodecOf,
  type ProposedValueChild,
  derivedRefKey,
  reconcileDerived,
  ProcessorRejection,
  scalarConversionBetween,
  type AnyPropertySchema,
  type BlockData,
  type SameTxCtx,
  type ScalarPresetConversion,
} from '@/data/api'
import { parsePropertyDefinitionMetadata } from '@/data/propertyDefinitionMetadata'
import { isResolvableFieldDefinition } from './propertySchemaResolution'
import { presetConfigProp, presetIdProp, propertyDefaultProp } from '@/data/properties'
import { peekRowProperty, storedPropertyValue } from '@/data/rowProperty'
import { materializePropertyChildrenForExistingRow, projectFieldRowValues, projectFieldValue } from './propertyChildrenProcessor'
import { projectedRefsForField } from './refProjection'
import { inlineJsonPath, jsonPathForProperty } from './typedBlockQuery'
import { jsonValuesEqual } from './jsonCanonical'
import {
  deriveReferenceColumns,
  sameTxReferenceTargetLookups,
} from './referenceTargetProcessor'
import {
  buildSchemaOrNull,
  definitionSchema,
  type UnbuildableCause,
} from '@/data/userSchemasService'
import {
  FANOUT_REPORT_STRIDE,
  reportPropertyDefinitionFanout,
} from '@/data/propertyDefinitionFanout'
import {
  STRANDED_CLAIM_RECOVERY,
  isGraphBackfillClaimActive,
} from './graphBackfillClaim'
import { PROPERTY_CELL_BACKFILL_ID } from './propertyCellBackfill'
import { REPAIR_DOWNLOADED_DATA_TITLE, WORKSPACE_AWAITS_SYNCED_VERSION_SQL } from './syncObserver/reconcile'
import {
  convertValueChildContent,
  valueChildContentToEncoded,
  fieldRowValues,
  memberKeysFor,
  propertyCellValueRejection,
  projectedValueCount,
  propertiesEqual,
  scalarValueRow,
  unionValuesAcrossFieldRows,
  type IsPropertyFieldDefinition,
} from '@/data/propertyChildren'

export const MIGRATE_PROPERTY_DEFINITION_PROCESSOR_NAME = 'core.migratePropertyDefinition'

/** The definition a row described BEFORE this tx, tombstone included.
 *
 *  `parsePropertyDefinitionMetadata` refuses a deleted row, which is right
 *  everywhere else — a tombstone publishes nothing, so it claims no name and
 *  the registry does not list it. But a definition being REVIVED still has
 *  consumers whose cells are keyed under the name in that bag and whose values
 *  are encoded under its preset, and those are exactly what the fan-out needs
 *  to re-key and re-encode from. Restoring and re-typing in one tx is otherwise
 *  skipped entirely, leaving every consumer in the old encoding while the
 *  rebuilt registry publishes the new codec. */
const definitionAsOfBefore = (
  row: BlockData,
): ReturnType<typeof parsePropertyDefinitionMetadata> =>
  parsePropertyDefinitionMetadata(row.deleted ? {...row, deleted: false} : row)

/** Did anything the codec is BUILT FROM change?
 *
 *  `tryBuildSchema` derives a codec from exactly two properties of the row — the
 *  preset id and the preset config — so comparing those answers the question
 *  exactly. Every observable derived from the codec only approximates it, and
 *  each approximation has a blind spot: `codec.type` cannot tell
 *  `optional-string` from `string`, a preset id alone cannot see a configurable
 *  preset whose `build(config)` returns a different codec, and the two together
 *  still miss a config edit that moves between codecs SHARING a type.
 *
 *  Deliberately wider than it needs to be: a config edit that did not move the
 *  encoding re-parses the value children, which writes nothing
 *  (`value.content !== canonical` guards it) and refuses nothing (a codec that
 *  reads leniently across the edit converts every value it already held). */
const codecInputsChanged = (before: BlockData, after: BlockData): boolean =>
  peekRowProperty(before, presetIdProp) !== peekRowProperty(after, presetIdProp)
  || !jsonValuesEqual(
    peekRowProperty(before, presetConfigProp),
    peekRowProperty(after, presetConfigProp),
  )

/**
 * Changes whose destination, or whose vacated name, is not this definition's to
 * write. The caller REFUSES the transaction over any of them that has consumers
 * (#1028): a rename whose consumers cannot be re-keyed is the mass silent unset
 * this pass exists to prevent, so committing the row without its fan-out is
 * committing half a change.
 *
 * `claimOf` answers who holds a name once THIS TX COMMITS, derived from the
 * ROWS rather than accumulated source by source: definitions the tx deletes,
 * revives, creates, renames or strips of their metadata all move a name, and
 * none of them appears in the tx-start registry under the name it ends up with.
 * It describes the state the tx WOULD commit, which is the state the refusal is
 * judged against.
 *
 *  - The DESTINATION is contested when anyone ELSE holds it after commit, or
 *    when anyone else ARRIVES at it. Two definitions landing on one key means
 *    the later write wins a race the rebuilt registry may decide the other way.
 *  - The name being VACATED is contested when anyone else will hold it whose
 *    cells this pass does not fix. Whoever inherits the key this rename drops
 *    is stranded by it — unless they are a peer in this same batch, which
 *    re-keys its own consumers under that name in this same tx.
 *
 * `null` is not "nobody claims it" — it is a workspace with no registry, where
 * nothing can be judged, so it is contested too.
 *
 * WHAT THIS STILL DOES NOT REACH: a name's cells outlive the definition that
 * owned it, and the ways of leaving a name that do NOT pass through here — a
 * deletion, losing the definition metadata — still commit, leaving that
 * definition's consumers keyed under a name whoever takes it next reads through
 * their own schema. That is the same question one step out, and the answers are
 * a reconcile or retiring the departing cells (#1031).
 */
export interface NameClaim {
  /** Definitions that will STILL hold this name once the tx commits, winner
   *  first — the tx-start claimants minus any the tx moves off it. The head is
   *  the one that projects, so an owner that leaves hands that role on. */
  readonly holding: readonly string[]
  /** Definitions that will NEWLY hold it: created, revived, or renamed onto
   *  it. */
  readonly arriving: readonly string[]
}

export const contestedChanges = <T extends {
  readonly fieldId: string
  readonly oldName: string
  readonly newName: string
}>(
  candidates: readonly T[],
  claimOf: (name: string) => NameClaim | null,
): T[] => {
  // ACCEPTED: a held change is no peer, so one tx swapping names with a
  // definition whose type does not load is refused here; a third name works.
  const batch = new Set(candidates.map(candidate => candidate.fieldId))
  return candidates.filter(candidate => {
    const destination = claimOf(candidate.newName)
    if (destination === null) return true
    const owner = destination.holding[0]
    if (owner !== undefined && owner !== candidate.fieldId) return true
    if (destination.arriving.some(peer => peer !== candidate.fieldId)) return true
    // A change that KEEPS its name vacates nothing, so the second half — who
    // inherits what this one drops — does not arise for it.
    if (candidate.oldName === candidate.newName) return false
    const vacated = claimOf(candidate.oldName)
    if (vacated === null) return true
    // A peer in this batch re-keys its own consumers under the name it
    // inherits, in this same tx. EVERY candidate qualifies, not only the
    // uncontested ones: one contested candidate refuses the whole transaction,
    // so there is no outcome in which some fan-outs run and others do not.
    return ![...vacated.holding, ...vacated.arriving]
      .every(peer => peer === candidate.fieldId || batch.has(peer))
  })
}

/** What the user is told when a transaction is refused. */
interface Refusal {
  readonly code: string
  readonly message: string
}

/** A change whose fan-out cannot run, held with the refusal it ends in: the
 *  caller refuses the transaction once any held change has a consumer. */
interface HeldChange {
  readonly fieldId: string
  readonly refusal: Refusal
  readonly scalarName?: string
}

const UNBUILDABLE_REFUSAL: Refusal = {
  code: 'property.definition-change.unbuildable',
  message:
    'cannot give a property definition a value type that does not load on '
    + 'this device: the blocks using it could not be updated to match. Choose '
    + 'a type that loads, or enable the plugin that provides it first.',
}

const CONTESTED_REFUSAL: Refusal = {
  code: 'property.definition-change.contested',
  message:
    'cannot rename or re-type a property definition while another definition '
    + 'claims one of the names involved: which of them the property answers '
    + 'to afterwards is not this edit\'s to decide, so the blocks using it '
    + 'could not be updated. Resolve the duplicate name first, or make the '
    + 'changes in separate edits.',
}

const DELETE_KEEPS_VALUES = 'or delete the property definition; the values blocks '
  + 'hold under it stay.'
/** Under version skew a definition that fails here works on a newer device, and
 *  deleting it deletes it there too — so updating comes first wherever it can
 *  help. */
const UPDATE_FIRST = `Update the plugin or the app on this device and try again, ${DELETE_KEEPS_VALUES}`

const CURRENT_TYPE_UNAVAILABLE: Record<UnbuildableCause, {
  problem: (type: string) => string
  wayOut: string
}> = {
  'no-preset': {
    problem: () => 'it has no type set',
    wayOut: `Delete the property definition instead; the values blocks hold under it stay.`,
  },
  'preset-not-loaded': {
    problem: type => `its type ${type}comes from a plugin, or a newer version of the `
      + 'app, that is not loaded on this device',
    wayOut: `Enable that plugin or update the app on this device and try again, ${
      DELETE_KEEPS_VALUES}`,
  },
  'config-unreadable': {
    problem: type => `the stored settings of its type ${type}cannot be read on this device`,
    wayOut: UPDATE_FIRST,
  },
  'build-failed': {
    problem: type => `its type ${type}fails to build on this device`,
    wayOut: UPDATE_FIRST,
  },
}

/** Only the codec that WROTE a value child can say what it holds — the JSON
 *  `"x"` and the three-character string `"x"` are the same text (#1055), and
 *  one member row of a list reads like a scalar's only row (#1090). So the
 *  message offers making that codec available where that is possible, or
 *  deleting the definition — never a re-type, which this same refusal would
 *  stop (#1077). */
const currentTypeUnavailableRefusal = (
  name: string,
  presetId: string,
  cause: UnbuildableCause,
): Refusal => {
  const {problem, wayOut} = CURRENT_TYPE_UNAVAILABLE[cause]
  return {
    code: 'property.definition-change.current-type-unavailable',
    message:
      `cannot rename or re-type property "${name}": `
      + `${problem(presetId ? `"${presetId}" ` : '')}, so the blocks using it `
      + `could not be updated to match. ${wayOut}`,
  }
}

/** Refusing every definition rename and re-type, and every rename or revival
 *  that leaves a name shared, for as long as the cell-to-children backfill
 *  holds this workspace's claim (#1029).
 *
 *  The recovery half is {@link STRANDED_CLAIM_RECOVERY}, shared with the pass's
 *  own report of a claim held elsewhere, so an operator who meets both does not
 *  read them as two situations with two things to do.
 *
 *  An in-flight claim is a PROXY for "this workspace still has cell-only
 *  consumers". The exact question needs an unindexed `json_each` scan over
 *  every bag, inside the user's own editing transaction — declined in #1029.
 *  So it does not reach a write that skips the same-tx processors, which
 *  replay does by design; a claim released or completed while consumers
 *  remain; a definition created mid-run (#1052, #1050); or a DELETION, which
 *  leaves no changed name or codec to collect (#1042).
 *
 *  DECLINED: disabling the schema editor under the same predicate. Every
 *  write to a definition already goes through `repo.tx`, so it added a
 *  surface without adding a refusal. */
const MIGRATION_RUNNING_REFUSAL = {
  code: 'property.definition-change.migration-running',
  message:
    'The properties migration is running on this workspace, so a property '
    + 'definition cannot be renamed, given a different type, or restored under a '
    + 'name another definition holds yet: blocks it has not reached still hold '
    + 'this property under its current name, and it would never convert them. '
    + `Wait for it to finish — ${STRANDED_CLAIM_RECOVERY}.`,
} as const

/** Refusing to let a renamed or revived definition answer to a name another
 *  definition holds while either of them has consumers. Two claimants are a
 *  state the registry models — it publishes the OLDER one — but entering it
 *  here would hand the newer definition's consumers to the older: their cells
 *  read through its codec, and the next write by name grows a field row for
 *  it beside theirs. Two unused definitions may still share a name. */
const SHARED_NAME_REFUSAL = {
  code: 'property.definition-change.shared-name',
  message:
    'cannot give a property definition a name another definition already '
    + 'answers to while blocks use either of them: the blocks would be read '
    + 'through whichever definition is older. Rename or delete one of them first.',
} as const

/** Refusing any definition change while a version this device has never held
 *  waits to be applied anywhere in the workspace. A per-row check at the writes
 *  is not enough: the fan-out also computes from rows it does not write, uploads
 *  the definition's own bag, and cannot see a consumer whose field row has not
 *  been applied. Skipping the affected rows, as background projection does,
 *  would leave them under the old name or encoding.
 *
 *  ACCEPTED: a row that can never be applied refuses every such change in its
 *  workspace until it is repaired. One that cannot be read cannot be ruled out
 *  as a consumer. */
const SYNC_BEHIND_REFUSAL: Refusal = {
  code: 'property.definition-change.sync-behind',
  message:
    'The property was not changed: newer versions of some blocks are downloaded '
    + 'but not applied on this device yet, and the change could overwrite or miss '
    + 'them. Try again in a moment. If it keeps refusing, run '
    + `“${REPAIR_DOWNLOADED_DATA_TITLE}” from the command palette.`,
}

type CollectedChanges =
  | 'unjudgeable'
  | {
      readonly changes: DefinitionChange[]
      /** Changes whose ROW commits but whose fan-out cannot run, with the
       *  reason that decides what the user is told. Held rather than dropped:
       *  each leaves consumers holding values in an encoding the registry will
       *  not be reading them with, so the caller refuses the transaction once
       *  any of them has a consumer. */
      readonly unfanoutable: readonly HeldChange[]
      /** Every claimant of a name that an EXISTING definition arrives at — by
       *  rename or revival — and that more than one definition will hold once
       *  the tx commits. The registry ranks claimants oldest first, so the
       *  arrival can become the definition the incumbent's consumers are read
       *  and written through; the caller refuses once any of them has a
       *  consumer. */
      readonly sharedNameClaimants: readonly string[]
    }

interface DefinitionChange {
  readonly conversion?: ScalarPresetConversion
  readonly retainedDefault?: unknown
  readonly fieldId: string
  readonly oldName: string
  readonly newName: string
  /** The codec every value child is read under and the cell is projected with:
   *  the AFTER row's, which is the one the rebuilt registry will publish. A
   *  change whose after-row builds no codec never becomes a candidate — the
   *  caller refuses it instead. */
  readonly schema: AnyPropertySchema
  /** The codec the definition was PUBLISHING, which is what says what a stored
   *  value child HOLDS — the schema `convertValueChildContent` re-spells FROM,
   *  and what tells a value this edit takes away from one that was already
   *  unreadable. A change whose before row builds none is held instead. */
  readonly beforeSchema: AnyPropertySchema
  /** The stored ENCODING may now differ, so value-child content is rewritten.
   *  False for a pure rename, where the encoding is untouched and the stored
   *  text is already what this codec writes. */
  readonly encodingChanged: boolean
}

/** Definition blocks in `changedRows` whose NAME or CODEC INPUTS changed this
 *  tx. A brand-new definition (no `before`) has no existing consumer cells and
 *  is skipped; one whose after-row builds no codec cannot be reprojected at all
 *  and is held for the caller's refusal, as is a change whose name another
 *  definition claims. */
const collectChanges = (
  ctx: SameTxCtx,
  workspaceId: string,
  changedRows: ReadonlyArray<{before: BlockData | null; after: BlockData | null}>,
): CollectedChanges => {
  // Pass 1: candidate changes (name or codec inputs differ, both rows build).
  const candidates: DefinitionChange[] = []
  const unfanoutable: HeldChange[] = []
  /** Any name this tx touches — enough to ask whether the WORKSPACE can be
   *  judged at all, which is not a question about the name. */
  let probeName: string | null = null
  for (const {before, after} of changedRows) {
    // `after.deleted` is defence in depth — deleting a definition is its own
    // operation, and a tx that deletes without also editing the name or preset
    // stops at the no-change guard below.
    if (after === null || after.deleted || before === null) continue
    const afterMeta = parsePropertyDefinitionMetadata(after)
    const beforeMeta = definitionAsOfBefore(before)
    // A row that was not a definition BEFORE re-enters with no before-state to
    // diff, so a bag edited while it was unpublished is invisible here — the
    // metadata arm of #1031, same accepted case as the tombstone one below.
    if (!afterMeta || !beforeMeta) continue
    // A SEED's name and preset are code-owned and frozen once shipped
    // (`seedIdentityLedger.ts`), so a change to either across a build is a
    // deliberate migration (#797) rather than a user edit for this pass to fan
    // out. The materializer writes those rows under Automation scope, which
    // would otherwise reach this processor. Unpinned: reaching it needs a
    // shipped seed to change a frozen field, which the ledger test refuses
    // first.
    if (afterMeta.seedKey !== undefined) continue
    // There is deliberately no eligibility check for SHADOWING here. The
    // contested-name refusal below already covers both of its shapes from the
    // other side — a shadowed definition renaming away is refused because a
    // peer claims the name it vacates, and one re-typing in place is refused
    // because it is not the head claimant of the name it keeps — and asking the
    // resolver "does this fieldId resolve" instead would conflate shadowing
    // with having no buildable codec, which is held below with a refusal of
    // its own.
    // Off the block's own rows, never the registry, whose tx-start snapshot is
    // at-or-older than `before` — a change an earlier tx already fanned out
    // would read as this one's and be re-encoded against the wrong before-state.
    //
    // ACCEPTED: a bag edited while the row was UNPUBLISHED (a tombstone, or a
    // row stripped of its metadata) is judged against the MOVED bag, and
    // nothing remembers the encoding its consumers are in. Re-encoding on every
    // revival instead is worse — re-parsing is not the identity for editable
    // representations, so it rewrites every plain restore. #1031.
    const renamed = beforeMeta.name !== afterMeta.name
    const encodingChanged = codecInputsChanged(before, after)
    // Every write to a definition block's bag reaches this processor —
    // MATERIALIZE's own field-row bookkeeping included. Without this, each one
    // would sweep every consumer of that definition inside the user's tx.
    if (!renamed && !encodingChanged) continue
    probeName ??= afterMeta.name
    // Above the destination's check: with no codec for what is stored, no
    // destination would let this change land, so the way out to name is the
    // one that does.
    const beforeBuild = definitionSchema(before, ctx.valuePresets, beforeMeta)
    if (beforeBuild.schema === null) {
      // The cause decides only the way out offered, never whether to refuse.
      const presetId = before.properties[presetIdProp.name]
      unfanoutable.push({
        fieldId: after.id,
        refusal: currentTypeUnavailableRefusal(
          beforeMeta.name, typeof presetId === 'string' ? presetId : '', beforeBuild.cause),
      })
      continue
    }
    const beforeSchema = beforeBuild.schema
    const afterSchema = buildSchemaOrNull(after, ctx.valuePresets, afterMeta)
    if (afterSchema === null) {
      // This tx leaves the row naming a codec that does not build, so nothing
      // here can reproject a single cell — and the row is the ONLY durable
      // record of what encoding its consumers are in. The destination preset
      // can arrive later with no definition-row transaction at all — an
      // extension registering, a code fix — at which point the registry
      // publishes its codec straight over values nothing re-encoded. Held for
      // the caller, which refuses if it has consumers.
      unfanoutable.push({fieldId: after.id, refusal: UNBUILDABLE_REFUSAL})
      continue
    }
    const conversion = scalarConversionBetween(
      ctx.valuePresets, peekRowProperty(before, presetIdProp), afterSchema,
    )
    // A legacy destination cell can hold an independent value with no definition.
    if (conversion && renamed) {
      throw new ProcessorRejection(
        'Change the property type without renaming it in the same edit.',
        'property.definition-change.rename-and-convert', {fieldId: after.id},
      )
    }
    const storedDefault = storedPropertyValue(after.properties, propertyDefaultProp.name)
    candidates.push({
      conversion,
      retainedDefault: jsonValuesEqual(storedDefault, storedPropertyValue(before.properties, propertyDefaultProp.name))
        ? storedDefault : undefined,
      fieldId: after.id,
      oldName: beforeMeta.name,
      newName: afterMeta.name,
      schema: afterSchema,
      beforeSchema,
      encodingChanged,
    })
  }
  // ONE derivation of what this tx does to names, read off the ROWS: every
  // definition it touches either keeps the name the tx-start registry files it
  // under, or LEAVES it — by being deleted, renamed, or stripped of the
  // metadata that made it a definition — and may land on a new one. The
  // registry lists no arrival (a created row has no entry, a revived one lost
  // its entry, a renamed one is still filed under its old name), and a revived
  // or created claimant never becomes a candidate either, so this is the only
  // place either can be seen. Both describe the state this tx WOULD commit,
  // which is the state the refusal has to be judged against.
  const released = new Set<string>()
  const arrivingByName = new Map<string, string[]>()
  /** Names an EXISTING user definition arrives at. A CREATED row is its
   *  writer's to police: `addSchema` refuses a claimed name, and seed
   *  materialization arrives where its own seed already claims. A seed row is
   *  skipped for that reason too — its declaration claims the name while the
   *  row is down, so a revival joins nobody. Defence in depth: no local edit
   *  puts a user definition on a seed's name. */
  const reclaimedNames = new Set<string>()
  for (const {before, after} of changedRows) {
    const beforeMeta = before !== null && !before.deleted
      ? parsePropertyDefinitionMetadata(before)
      : null
    const afterMeta = after !== null && !after.deleted
      ? parsePropertyDefinitionMetadata(after)
      : null
    if (beforeMeta === null && afterMeta === null) continue
    const keepsItsName = beforeMeta !== null && afterMeta !== null
      && beforeMeta.name === afterMeta.name
    if (keepsItsName) continue
    if (beforeMeta !== null) released.add(before!.id)
    if (afterMeta !== null) {
      const arriving = arrivingByName.get(afterMeta.name) ?? []
      arriving.push(after!.id)
      arrivingByName.set(afterMeta.name, arriving)
      if (before !== null && afterMeta.seedKey === undefined) reclaimedNames.add(afterMeta.name)
    }
  }
  // An arrival is judged against names too, so a revival needs the registry
  // as much as a change does.
  for (const name of reclaimedNames) probeName ??= name
  if (probeName === null) return {changes: [], unfanoutable, sharedNameClaimants: []}
  if (ctx.propertyDefinitionsClaimingName(workspaceId, probeName) === null) {
    return 'unjudgeable'
  }
  const claimOf = (name: string): NameClaim | null => {
    const atTxStart = ctx.propertyDefinitionsClaimingName(workspaceId, name)
    return atTxStart === null
      ? null
      : {
        holding: atTxStart.filter(fieldId => !released.has(fieldId)),
        arriving: arrivingByName.get(name) ?? [],
      }
  }
  const sharedNameClaimants = new Set<string>()
  for (const name of reclaimedNames) {
    // Past the probe: the registry is per workspace, so every name has a claim.
    const claim = claimOf(name)!
    const claimants = new Set([...claim.holding, ...claim.arriving])
    if (claimants.size > 1) for (const fieldId of claimants) sharedNameClaimants.add(fieldId)
  }
  if (candidates.length === 0 && unfanoutable.length === 0) {
    return {changes: [], unfanoutable, sharedNameClaimants: [...sharedNameClaimants]}
  }
  // Pass 2: hold every change whose destination or vacated name another
  // definition also claims — see `contestedChanges` for the two halves.
  const contested = contestedChanges(candidates, claimOf)
  for (const candidate of contested) {
    unfanoutable.push({fieldId: candidate.fieldId, refusal: CONTESTED_REFUSAL,
      scalarName: candidate.conversion && candidate.oldName})
  }
  // Defence in depth, and unpinnable through the public path: a contested
  // change either has a consumer, and then the caller refuses the whole tx, or
  // it has none and there is nothing for it to fan out to. Kept because the
  // cost of that reasoning going stale is a re-key under a name this definition
  // does not own.
  const refused = new Set(contested.map(candidate => candidate.fieldId))
  return {
    changes: candidates.filter(candidate => !refused.has(candidate.fieldId)),
    unfanoutable,
    sharedNameClaimants: [...sharedNameClaimants],
  }
}

/** One bound variable per changed definition would blow
 *  SQLITE_MAX_VARIABLE_NUMBER on a scripted transaction that edits a whole
 *  registry's worth of them, and this probe runs INSIDE the user's tx — so the
 *  throw would take their entire edit down. */
export const FIELD_PROBE_CHUNK = 500

/** Live parents holding a live field row for any of `fieldIds` — the fan-out's
 *  gate, and what it walks. The refusals ask the wider
 *  {@link anyBlockHoldsFieldRowFor}.
 *
 *  Deliberately NOT `isPropertyChildBackedWorkspace`. That flag lives on the
 *  workspace ROW, which syncs like any other, so a device lagging on it reads
 *  `cell` for a graph another device already flipped and materialized — and
 *  would skip a fan-out whose field rows it is holding, uploading a re-typed
 *  definition that its child-backed peers then read old encodings through. The
 *  flag was only ever a cheap proxy for this query, which asks the rows
 *  themselves and cannot be stale about rows this device has.
 *
 *  Field rows only, which means a parent the cell-to-children backfill has not
 *  reached yet is NOT a consumer here. The runbook flips before backfilling, so
 *  that window is real and a definition edit inside it strands those cells
 *  permanently — #1029.
 *
 *  The Set is load-bearing across chunks, not tidiness:
 *  `SELECT DISTINCT` dedupes only WITHIN one statement, so a parent consuming
 *  two changed definitions that land in different chunks would otherwise be
 *  visited — and re-keyed — twice. */
export const consumingParentIds = async (
  db: Pick<SameTxCtx['db'], 'getAll'>,
  workspaceId: string,
  fieldIds: readonly string[],
  chunkSize = FIELD_PROBE_CHUNK,
): Promise<string[]> => {
  const set = new Set<string>()
  for (let i = 0; i < fieldIds.length; i += chunkSize) {
    const chunk = fieldIds.slice(i, i + chunkSize)
    const rows = await db.getAll<{parent_id: string | null}>(
      `SELECT DISTINCT field.parent_id FROM ${consumingParentsFromSql(chunk.length)}`,
      [workspaceId, ...chunk],
    )
    for (const row of rows) if (row.parent_id !== null) set.add(row.parent_id)
  }
  return [...set]
}

/** §9 selection discipline: field-row discovery keys on the BIT plus the
 *  target (an unmarked `((fieldId))` link row is not a consumer), and
 *  `parent_id IS NOT NULL` — a marked workspace-root row is user content, not
 *  a field row (§9 root half) — never re-key it. Every field-row question this
 *  pass asks starts here. */
const fieldRowsFromSql = (targetCount: number): string =>
  `blocks field
    WHERE field.workspace_id = ?
      AND field.reference_target_id IN (${Array.from({length: targetCount}, () => '?').join(', ')})
      AND field.is_field_form = 1
      AND field.deleted = 0 AND field.parent_id IS NOT NULL`

/** The OWNER must be live too, and that is the half a `deleted = 0` on the
 *  field row does not cover: a soft-deleted block can still own live field
 *  rows. Its bag is history and re-keying it is declined — the live set is
 *  bounded by current usage while the tombstoned set is bounded by ALL-TIME
 *  usage, so re-keying it would put an unbounded write in the user's own
 *  transaction, and #1023 fixes the restore case where it belongs, at
 *  restore. Asked HERE rather than skipped during the walk, so that the
 *  COUNT excludes them as well: on a graph with a long delete history that
 *  number is what decides whether the user is asked at all, and it must not
 *  promise blocks the change will pass over.
 *
 *  Spelled once because two callers ask the same question for one gesture:
 *  {@link countConsumingParents} sizes the fan-out for the confirmation, and
 *  {@link consumingParentIds} then walks it. A drifted copy would show the
 *  user a number that is not the work they consented to. */
const consumingParentsFromSql = (targetCount: number): string =>
  `${fieldRowsFromSql(targetCount)}
      AND EXISTS (
        SELECT 1 FROM blocks owner
         WHERE owner.id = field.parent_id AND owner.deleted = 0
      )`

const liveBagConsumers = (workspaceId: string, name: string) => ({
  sql: `SELECT id FROM blocks
        WHERE workspace_id = ? AND deleted = 0 AND json_type(properties_json, ?) IS NOT NULL`,
  params: [workspaceId, jsonPathForProperty(name)],
})

/** Whether any block holds a live field row for one of `fieldIds`, a DELETED
 *  owner included — the question the contested and shared-name refusals ask,
 *  which is wider than the fan-out's. Declining to re-key a deleted owner is a
 *  cost bound, not independence from the definition: while its field rows are
 *  live they still bind it by id, and a restore brings it back reading
 *  whatever the name resolves to then.
 *
 *  Only that shape: a subtree delete tombstones the field rows with the owner,
 *  so a block deleted through the UI is not counted here, and a later restore
 *  of it is #1023's to reconcile. */
export const anyBlockHoldsFieldRowFor = async (
  db: Pick<SameTxCtx['db'], 'getOptional'>,
  workspaceId: string,
  fieldIds: readonly string[],
  chunkSize = FIELD_PROBE_CHUNK,
): Promise<boolean> => {
  for (let i = 0; i < fieldIds.length; i += chunkSize) {
    const chunk = fieldIds.slice(i, i + chunkSize)
    const row = await db.getOptional<{held: number}>(
      `SELECT 1 AS held FROM ${fieldRowsFromSql(chunk.length)} LIMIT 1`,
      [workspaceId, ...chunk],
    )
    if (row !== null) return true
  }
  return false
}

/** Which of `fieldIds` any block holds a live field row for — the same rows,
 *  deleted owners included, that {@link anyBlockHoldsFieldRowFor} asks about,
 *  answered per definition for a caller that must say WHICH one holds a
 *  transaction up. */
export const fieldIdsHeldByAnyBlock = async (
  db: Pick<SameTxCtx['db'], 'getAll'>,
  workspaceId: string,
  fieldIds: readonly string[],
  chunkSize = FIELD_PROBE_CHUNK,
): Promise<Set<string>> => {
  const held = new Set<string>()
  for (let i = 0; i < fieldIds.length; i += chunkSize) {
    const chunk = fieldIds.slice(i, i + chunkSize)
    const rows = await db.getAll<{reference_target_id: string}>(
      `SELECT DISTINCT field.reference_target_id FROM ${fieldRowsFromSql(chunk.length)}`,
      [workspaceId, ...chunk],
    )
    for (const row of rows) held.add(row.reference_target_id)
  }
  return held
}

/** How many parents a change to ONE definition would re-key.
 *
 *  Single definition rather than the set {@link consumingParentIds} takes: a
 *  count across several needs that function's cross-chunk `Set` to avoid
 *  double-counting a parent consuming two of them, and no caller has that
 *  question — a gesture edits one definition row. */
export const countConsumingParents = async (
  db: Pick<SameTxCtx['db'], 'getOptional'>,
  workspaceId: string,
  fieldId: string,
  scalarName?: string,
): Promise<number> => {
  if (scalarName !== undefined) {
    const bags = liveBagConsumers(workspaceId, scalarName)
    const row = await db.getOptional<{count: number}>(
      `SELECT COUNT(*) AS count FROM (
         SELECT field.parent_id FROM ${consumingParentsFromSql(1)}
         UNION ${bags.sql}
       )`,
      [workspaceId, fieldId, ...bags.params],
    )
    return row?.count ?? 0
  }
  const row = await db.getOptional<{count: number}>(
    `SELECT COUNT(DISTINCT field.parent_id) AS count
       FROM ${consumingParentsFromSql(1)}`,
    [workspaceId, fieldId],
  )
  return row?.count ?? 0
}

/** A value row carrying the text the edit rewrites it to. */
type CanonicalValueRow = Pick<BlockData, 'id' | 'content' | 'referenceTargetId'>

/** The rows a cell's value can be carried from: the one row a scalar shows, or
 *  every readable member of a list. A list member awaiting its reference target
 *  is not one, so a re-type over it is refused until it resolves. */
const rowsHeldByCell = (
  schema: AnyPropertySchema, perFieldRow: readonly (readonly BlockData[])[],
): BlockData[] => {
  const rows = unionValuesAcrossFieldRows(schema, perFieldRow)
  if (memberCodecOf(schema.codec) === undefined) {
    const shown = scalarValueRow(schema, rows)
    return shown === undefined ? [] : [shown]
  }
  const keys = memberKeysFor(schema)
  return rows.filter(row => keys.row(row).denotesValue)
}

/** How many values this change takes away from ONE parent, comparing what the
 *  definition WAS publishing against what it will publish now.
 *
 *  AT CELL GRAIN, which is the grain the question is about. Asking it per value
 *  row instead — "could the old codec read this text where the new one cannot"
 *  — is a proxy for "was it in the cell", and it is wrong in both directions: a
 *  divergent peer row under a scalar was never projected and would refuse for
 *  nothing, while narrowing a LIST to a scalar loses every member past the
 *  first with every row individually converting fine.
 *
 *  THE BEFORE SIDE IS THE CHILDREN, not the stored cell: the cell is derived,
 *  and one that disagrees with its children is stale by definition — the next
 *  projection drops the difference whether or not this edit happens. The one
 *  exception is the projection's own: a member the rows cannot resolve yet is
 *  held where the stored cell holds it ({@link projectFieldValue}).
 *
 *  THE AFTER SIDE COUNTS ONLY THE ROWS THE CELL HELD. A row the old type did not
 *  show (a conflicting peer, a blank, unreadable text) can be the one the new
 *  type reads, and it must not make up for a value this edit takes away. */
const valuesLostBy = (
  change: DefinitionChange,
  perFieldRow: readonly (readonly BlockData[])[],
  canonicalized: readonly (readonly CanonicalValueRow[])[],
  projected: unknown,
  stored: unknown,
): number => {
  // A SHORT-CIRCUIT, not a guard: deleting it changes no outcome, because a
  // rename re-spells nothing and both sides then project identically. It saves
  // rebuilding the before-projection over every value of every consumer on the
  // commonest edit there is.
  if (!change.encodingChanged) return 0
  // At cell grain, through the writers' own read, so a member the rows cannot
  // resolve yet counts as held only where the stored cell holds it.
  const held = projectedValueCount(change.beforeSchema, projectFieldValue(change.beforeSchema, perFieldRow, stored))
  if (held === 0) return 0
  const heldIds = new Set(rowsHeldByCell(change.beforeSchema, perFieldRow).map(row => row.id))
  const carried = projectFieldRowValues(
    change.schema, canonicalized.map(rows => rows.filter(row => heldIds.has(row.id))), undefined)
  const lost = Math.max(0, held - projectedValueCount(change.schema, carried))
  if (lost > 0 || memberCodecOf(change.schema.codec) !== undefined) return lost
  // A scalar has room for one row, so another row's value there hides this one.
  return jsonValuesEqual(carried, projected) ? 0 : 1
}

interface ConversionRefusal {reasons: Map<string, number>; count: number; blockIds: Set<string>}

const recordRefusal = (refusals: Map<string, ConversionRefusal>, fieldId: string, ownerId: string, reason: string) => {
  const held = refusals.get(fieldId) ?? {reasons: new Map<string, number>(), count: 0, blockIds: new Set<string>()}
  held.count++
  held.reasons.set(reason, (held.reasons.get(reason) ?? 0) + 1)
  held.blockIds.add(ownerId)
  refusals.set(fieldId, held)
}

/** Count refusals across all consumers before aborting the definition edit. */
const convertedScalar = async (
  change: DefinitionChange, ctx: SameTxCtx, workspaceId: string,
  encoded: unknown, refusals: Map<string, ConversionRefusal>, ownerId: string, sourceText?: string,
) => {
  const result = await change.conversion!.convert(encoded, {tx: ctx.tx, types: ctx.types, propertySchemas: ctx.propertySchemas, workspaceId}, sourceText)
  if ('encoded' in result) {
    if (result.encoded === undefined) throw new Error('A scalar conversion must return a stored value')
    if (!propertyCellValueRejection(change.schema, result.encoded)) return result
    recordRefusal(refusals, change.fieldId, ownerId, 'destination type cannot store this value')
  } else {
    recordRefusal(refusals, change.fieldId, ownerId, result.refused)
  }
  return undefined
}

/** Apply every change that owns a field row under ONE parent, in one cell write.
 *
 *  SWAP-SAFE, and that is why the drops and the assignments are collected for
 *  EVERY change first and applied in two phases: with `a->b` and `b->a` in one
 *  tx, dropping and assigning per change in turn makes b's drop delete the key
 *  a just assigned, and one of the two values is gone. Two phases have no
 *  intermediate state at all — the swap lands as one write.
 *
 *  No ancestry gate (§9 flat recognition): ANY block owning recognized field
 *  rows — value rows and field rows included — re-keys like every other owner;
 *  its `::` children are its field rows at any depth. The write is
 *  `skipMetadata` machinery, not a "last edited" bump. */
const applyToParent = async (
  ctx: SameTxCtx,
  parentId: string,
  changes: readonly DefinitionChange[],
  isFieldDefinition: IsPropertyFieldDefinition,
  lostByField: Map<string, number>,
  lostParents: Set<string>,
  refusals: Map<string, ConversionRefusal>,
  childBacked: boolean,
): Promise<void> => {
  const parent = await ctx.tx.get(parentId)
  // Tombstoned owners are excluded by `consumingParentsFromSql`, which is the
  // one place that decides what a consumer is — so this is only the row
  // vanishing between the probe and here.
  if (parent === null) return
  const referenceLookups = sameTxReferenceTargetLookups(ctx.tx)
  const siblings = await ctx.tx.childrenOf(parentId, undefined)
  // Collected across EVERY change, then applied in two phases below — see the
  // swap note in this function's doc.
  const oldNames: string[] = []
  const assignments: Array<{name: string; value: unknown; unset: boolean}> = []
  for (const change of changes) {
    // Without a live field row a scalar conversion reads the stored cell directly.
    const perFieldRow = await fieldRowValues(
      ctx.tx, siblings, change.fieldId, isFieldDefinition,
    )
    if (perFieldRow === null) {
      const held = storedPropertyValue(parent.properties, change.oldName)
      if (!change.conversion || held === undefined) continue
      const converted = await convertedScalar(change, ctx, parent.workspaceId, held, refusals, parentId)
      if (converted === undefined) continue
      if (childBacked) {
        const schema = {...change.schema, fieldId: change.fieldId}
        await materializePropertyChildrenForExistingRow(ctx.tx,
          {...parent, properties: {...parent.properties, [schema.name]: converted.encoded}},
          {resolveNameSchema: () => schema}, [schema.name])
      }
      assignments.push({name: change.newName, value: converted.encoded, unset: false})
      continue
    }
    if (change.conversion && !childBacked) {
      const projected = projectFieldRowValues(change.beforeSchema, perFieldRow, undefined)
      if (!jsonValuesEqual(storedPropertyValue(parent.properties, change.oldName), projected)) {
        recordRefusal(refusals, change.fieldId, parentId, 'stored cell and field rows disagree')
        continue
      }
    }
    const canonicalized: CanonicalValueRow[][] = []
    for (const values of perFieldRow) {
      const group: CanonicalValueRow[] = []
      for (const value of values) {
        // A RENAME touches no encoding, so there is nothing to convert: the
        // stored text is already what this codec writes, and re-spelling it
        // would edit text a person chose. Every row goes through unchanged and
        // the aggregate drops whatever it cannot read, exactly as the
        // projection does — which is what makes "a rename can lose nothing"
        // true by construction rather than by argument.
        if (!change.encodingChanged) {
          group.push(value)
          continue
        }
        // At value-child GRAIN, both ways: under a list codec this row holds
        // ONE member, and reading it against the whole-array grammar would
        // make every member unreadable.
        //
        // A bare `null` is ambiguous — a literal to a codec that rejects
        // null, the unset sentinel to one that accepts it (#1030). The value
        // route settles it with the codec that WROTE the row, wherever the
        // new one has a spelling for what that read; where it has none the
        // text route re-reads `null` and the ambiguity decides the other way
        // (`list` -> `string`).
        let proposed: ProposedValueChild
        if (change.conversion) {
          let encoded: unknown
          try {
            encoded = valueChildContentToEncoded(change.beforeSchema, value)
          } catch {
            recordRefusal(refusals, change.fieldId, parentId, 'unreadable source')
            continue
          }
          const converted = await convertedScalar(change, ctx, parent.workspaceId, encoded, refusals, parentId, value.content)
          if (converted === undefined) continue
          const [child] = await ctx.tx.propertyValueChildContents(change.schema, converted.encoded, parent.workspaceId)
          proposed = child!
        } else {
          const conversion = convertValueChildContent(change.beforeSchema, change.schema, value)
          if (conversion.outcome === 'unreadable') continue
          proposed = 'encoded' in conversion && !memberCodecOf(change.schema.codec)
            ? (await ctx.tx.propertyValueChildContents(change.schema, conversion.encoded, parent.workspaceId))[0]!
            : {content: conversion.content}
        }
        const canonical = proposed.content
        if (value.content === canonical) {
          const target = proposed.referenceTargetId ?? value.referenceTargetId
          if (target !== value.referenceTargetId) await ctx.tx.stampReferenceTarget(value.id, target ?? null, false)
          group.push({...value, referenceTargetId: target})
          continue
        }
        // Re-stamp the reference columns from the REWRITTEN content, the same
        // duty every same-tx processor that rewrites `content` after
        // `core.deriveReferenceTarget` already ran carries (merge retarget,
        // deleted-block inlining). This processor's writes are
        // `settledWrites`, so the derive re-run will never revisit the row —
        // the column would keep naming a target the content no longer
        // references. Retyping a ref property to a text one is the case:
        // `((id))` becomes the bare id. Always an update of an existing row,
        // so an unresolvable alias clears the column rather than preserving a
        // prior id.
        const derived = proposed.referenceTargetId
          ? {targetId: proposed.referenceTargetId, isFieldForm: false}
          : await deriveReferenceColumns(canonical, parent.workspaceId, referenceLookups)
        const patch: Parameters<typeof ctx.tx.update>[1] = {content: canonical}
        const nextTargetId = derived.targetId ?? null
        group.push({...value, content: canonical, referenceTargetId: nextTargetId})
        if ((value.referenceTargetId ?? null) !== nextTargetId) {
          patch.referenceTargetId = nextTargetId
        }
        // Defence in depth, and kept so this stays the same two-column derive
        // every other inline re-stamp does: a VALUE child is bit-filtered out
        // of `isFieldValueChild` if it carries the field-form marker, so it
        // cannot be field-form before the rewrite, and escaping cannot make it
        // one afterwards.
        if ((value.isFieldForm ?? false) !== derived.isFieldForm) {
          patch.isFieldForm = derived.isFieldForm
        }
        await ctx.tx.update(value.id, patch, {skipMetadata: true})
      }
      canonicalized.push(group)
    }
    // The projection's own value, over the CANONICAL text because that is what
    // gets published. A rename keeps the stored cell's members the rows cannot
    // read yet; a re-encode cannot carry old-encoded members across, so
    // `valuesLostBy` counts them and the edit refuses instead.
    const stored = storedPropertyValue(parent.properties, change.oldName)
    const projected = change.encodingChanged
      ? projectFieldRowValues(change.schema, canonicalized, undefined)
      : projectFieldValue(change.schema, canonicalized, stored)
    const lost = valuesLostBy(change, perFieldRow, canonicalized, projected, stored)
    if (lost > 0) {
      lostByField.set(change.fieldId, (lostByField.get(change.fieldId) ?? 0) + lost)
      lostParents.add(parentId)
    }
    if (change.oldName !== change.newName) oldNames.push(change.oldName)
    // ALWAYS publish. The cell is projected FROM the children, so publishing
    // what they now read as is the only write that leaves the two agreeing; a
    // skipped publish leaves the cell holding what an EARLIER codec projected,
    // which the next reprojection silently replaces — the deferred emptying
    // #1024 is about. It is also what a rename needs: the old key is dropped
    // just below, so declining to write the new one drops the property
    // outright, every readable member of it included.
    //
    // Nothing is ever published over a value this change takes away, because
    // `valuesLostBy` counted it and the caller refuses the whole transaction
    // before any of this commits.
    assignments.push({
      name: change.newName, value: projected, unset: projected === undefined,
    })
  }
  // Resolving a reference can repair the very row whose properties are being migrated.
  const current = changes.some(change => change.conversion) ? (await ctx.tx.get(parentId))! : parent
  const next = {...current.properties}
  for (const name of oldNames) delete next[name]
  for (const assignment of assignments) {
    if (assignment.unset) delete next[assignment.name]
    else next[assignment.name] = assignment.value
  }
  if (propertiesEqual(current.properties, next)) return
  const refs = changes.flatMap(change => change.conversion
    ? projectedRefsForField({...current, properties: next}, change.schema, change.newName) : [])
  const references = refs.length ? reconcileDerived({prior: current.references, recomputed: refs, keyOf: derivedRefKey}) : current.references
  await ctx.tx.update(parentId, {properties: next, references}, {skipMetadata: true})
}

export const MIGRATE_PROPERTY_DEFINITION_PROCESSOR = defineSameTxProcessor({
  name: MIGRATE_PROPERTY_DEFINITION_PROCESSOR_NAME,
  // `deleted` as well as `properties`, because the claim model in
  // `collectChanges` has to see definitions this tx REMOVES or REVIVES, and
  // neither touches the bag. The field watch compares by VALUE, so a
  // `tx.restore` that rewrites an identical properties_json does not register
  // as a properties change at all. Ordinary block deletes now reach this
  // processor and stop at the first metadata parse, before any query.
  watches: {kind: 'field', table: 'blocks', fields: ['properties', 'deleted']},
  // settledWrites (issue #402): the consuming-cell re-keys and value-child
  // re-encodes this processor writes must NOT mark rows dirty for the
  // derivation re-run pass. The re-run's MATERIALIZE resolves names against the
  // same stale tx-start registry described in fact 2 above — it would read the
  // dropped OLD name as a user's key deletion and tombstone the field rows this
  // pass must keep. Both writes are already convergent with the children by
  // construction (the cell is projected FROM them, the content is canonicalized
  // under the codec the cell was projected with), so suppressing re-derivation
  // loses nothing. Deliberately NOT rerunOnDirtyRows: a plugin editing a
  // definition mid-pass has no reachable flow today, and a re-run against the
  // stale registry would only widen fact 2's blast radius.
  settledWrites: true,
  apply: async (event, ctx) => {
    const collected = collectChanges(ctx, event.workspaceId, event.changedRows)
    if (collected === 'unjudgeable') {
      // Refuse the whole tx rather than commit half of it. `repo.tx` surfaces a
      // ProcessorRejection to the toast layer and rolls back, so the definition
      // row does not land either — which is the point: a re-typed definition
      // whose consumers were never re-encoded has no repair path left, and a
      // client with no registry for this workspace cannot recognize its field
      // rows or judge its names well enough to provide one.
      throw new ProcessorRejection(
        'cannot edit a property definition in a workspace this client has no '
        + 'definition registry for: its consuming blocks could not be updated '
        + 'to match. Open that workspace and try again.',
        'property.definition-change.unjudgeable',
        {workspaceId: event.workspaceId},
      )
    }
    const {changes, unfanoutable, sharedNameClaimants} = collected
    // ABOVE the refusal below and above the two dormancy returns under it:
    // every one of those asks about FIELD ROWS, and the hazard here is a
    // consumer that has none. The runbook flips before backfilling, so a
    // chunked backfill's un-reached parents hold cells for this definition and
    // no field row — which makes a definition with NO field rows the WORST
    // case rather than an exempt one.
    //
    // Permanent rather than late, and NOT because later batches stop resolving
    // the old name — the pass holds ONE resolver for its whole run (see where
    // `resolveNameSchema` is bound in `Repo`), so they go on resolving it. That
    // is what makes it permanent: the parents the fan-out reached are re-keyed,
    // the parents it did not are materialized under the name and codec this tx
    // just moved off, and nothing re-derives either half afterwards. DECLINED,
    // fanning out to those owners instead: finding them is an unindexed
    // `json_each` scan over the workspace's bags inside the user's own editing
    // transaction (#1029).
    //
    // The first two lists PARTITION the renames and re-types this tx makes —
    // every candidate ends in exactly one of them — and the third is non-empty
    // exactly when an arrival leaves a name with a second claimant, which is
    // the shared-name refusal's question and needs field rows as much. So
    // together they answer "does this transaction change what a name resolves
    // to", which is the question here. Reading them is sound only while that
    // holds: a change dropped into NONE would commit with its consumers
    // unreached and this gate would not even look. #1028 made the contested
    // ones held rather than dropped, which closed the last such path.
    //
    // What the gate keeps out is the writes that change no name's meaning — a
    // CREATE has no before row, a revival onto a free name hands its consumers
    // to nobody else, and neither an unrelated bag edit nor the materializer's
    // own field-row bookkeeping survives `collectChanges`. That is what lets
    // the migration gesture mint its orphan definitions while holding its own
    // claim.
    const touched = [
      ...changes.map(change => change.fieldId),
      ...unfanoutable.map(held => held.fieldId),
      ...sharedNameClaimants,
    ]
    if (touched.length === 0) return
    // The TRANSACTION's own view, like every other read here. The claim is
    // synced data, so a peer device holding the row refuses too.
    if (await isGraphBackfillClaimActive(
      ctx.db, event.workspaceId, PROPERTY_CELL_BACKFILL_ID,
    )) {
      throw new ProcessorRejection(
        MIGRATION_RUNNING_REFUSAL.message, MIGRATION_RUNNING_REFUSAL.code,
        {workspaceId: event.workspaceId, fieldIds: touched},
      )
    }
    if (unfanoutable.length > 0) {
      // Only a change with CONSUMERS strands anything of its own; one on an
      // unused definition is the user's to make, and telling them to fix
      // something first would be friction for nothing. Asked as widely as the
      // other refusals — a deleted owner still binds the definition by its
      // field rows — and per definition, so the refusal is named for the first
      // held change that has consumers: an unused one ahead of it would pass
      // alone, and its way out would not be this edit's. The consumers of a
      // definition it would SHARE a name with are the next check's.
      const consumed = await fieldIdsHeldByAnyBlock(
        ctx.db, event.workspaceId, unfanoutable.map(held => held.fieldId),
      )
      for (const held of unfanoutable) {
        if (!held.scalarName || consumed.has(held.fieldId)) continue
        if (await ctx.db.getOptional(`SELECT 1 FROM blocks WHERE workspace_id = ? AND
          json_type(properties_json, ${inlineJsonPath(held.scalarName)}) IS NOT NULL LIMIT 1`, [event.workspaceId])) {
          consumed.add(held.fieldId)
        }
      }
      const blocking = unfanoutable.find(held => consumed.has(held.fieldId))
      if (blocking !== undefined) {
        // ONE refusal per transaction, whichever is found first — the user
        // fixes one at a time either way, and a combined message would
        // describe a state that no longer exists after the first fix.
        const {code, message} = blocking.refusal
        throw new ProcessorRejection(
          message, code, {fieldIds: unfanoutable.map(held => held.fieldId)},
        )
      }
    }
    if (sharedNameClaimants.length > 0 && await anyBlockHoldsFieldRowFor(
      ctx.db, event.workspaceId, sharedNameClaimants,
    )) {
      throw new ProcessorRejection(
        SHARED_NAME_REFUSAL.message, SHARED_NAME_REFUSAL.code,
        {fieldIds: sharedNameClaimants},
      )
    }
    // Before the return below: a held change was let past for having no consumer
    // HERE, and one may be waiting to be applied.
    if (await ctx.db.getOptional(WORKSPACE_AWAITS_SYNCED_VERSION_SQL, [event.workspaceId]) !== null) {
      throw new ProcessorRejection(
        SYNC_BEHIND_REFUSAL.message, SYNC_BEHIND_REFUSAL.code, {fieldIds: touched},
      )
    }
    if (changes.length === 0) return
    const changingFieldIds = changes.map(change => change.fieldId)
    const parents = new Set(await consumingParentIds(
      ctx.db, event.workspaceId, changingFieldIds,
    ))
    const refusals = new Map<string, ConversionRefusal>()
    const conversions = changes.filter(change => change.conversion)
    const childBacked = conversions.length > 0 && await ctx.tx.isPropertyChildBackedWorkspace(event.workspaceId)
    for (const change of conversions) {
      // Pre-children workspaces hold their editable values directly on the owner.
      const bags = liveBagConsumers(event.workspaceId, change.oldName)
      const rows = await ctx.db.getAll<{id: string}>(bags.sql, bags.params)
      for (const row of rows) parents.add(row.id)
      if (change.retainedDefault !== undefined) {
        const converted = await convertedScalar(change, ctx, event.workspaceId, change.retainedDefault, refusals, change.fieldId)
        if (converted !== undefined) await ctx.tx.setProperty(change.fieldId, propertyDefaultProp, converted.encoded)
      }
    }
    // This tx PARSED and BUILT each changing definition's row, so its field
    // rows are recognized without asking the resolver — whose tx-start registry
    // can still answer `definition-unavailable` for it while the projector has
    // not yet rebuilt after its preset loaded. Every OTHER fieldId encountered
    // walking a parent's children is the resolver's to classify.
    const changing = new Set(changingFieldIds)
    const isFieldDefinition: IsPropertyFieldDefinition = (fieldId) =>
      changing.has(fieldId)
      || isResolvableFieldDefinition(
        ctx.resolvePropertySchemaField(event.workspaceId, fieldId),
      )
    const lostByField = new Map<string, number>()
    const lostParents = new Set<string>()
    let done = 0
    for (const parentId of parents) {
      await applyToParent(
        ctx, parentId, changes, isFieldDefinition, lostByField, lostParents, refusals, childBacked,
      )
      done += 1
      // No-op unless a gesture's run is open. The first report replaces
      // 'Starting…', every stride moves the bar, and the last keeps a total
      // that is not a multiple of the stride from sitting short while the
      // transaction commits.
      if (done === 1 || done === parents.size || done % FANOUT_REPORT_STRIDE === 0) {
        reportPropertyDefinitionFanout(changingFieldIds, done, parents.size)
      }
    }
    // REFUSE rather than commit a change that takes a value away. Every write
    // above rolls back with the definition row, so the graph is left exactly as
    // it was and the user can fix the values or pick a type that holds them.
    //
    // This is the third face of the one rule the other two refusals state: a
    // change must not leave a consumer holding a value in an encoding the
    // registry will not be reading it with. Reporting it after the fact instead
    // cannot keep that promise — the cell goes on holding what the old codec
    // projected until something reprojects it, and then the value is gone with
    // no record of what it was, which is #1024.
    //
    // One refusal per transaction, as for the held changes. The property is named by the
    // name it STILL ANSWERS TO after the rollback, never the one this tx tried
    // to give it, and the blocks ride on `meta` so a surface can offer them:
    // "fix those values" is not actionable without them.
    for (const change of changes) {
      const refusal = refusals.get(change.fieldId)
      if (refusal) {
        const reasons = [...refusal.reasons].map(([reason, count]) => `${count} ${count === 1 ? 'value' : 'values'} (${reason})`)
        throw new ProcessorRejection(
          `Cannot change "${change.oldName}". Fix ${reasons.join(', ')} before converting.`,
          'property.definition-change.unconvertible',
          {fieldId: change.fieldId, name: change.oldName, count: refusal.count, blockIds: [...refusal.blockIds]},
        )
      }
      const count = lostByField.get(change.fieldId) ?? 0
      if (count === 0) continue
      throw new ProcessorRejection(
        // Not "cannot be read": `valuesLostBy` counts what the cell would
        // STOP holding, and two readable values that re-spell to the same
        // text converge into one, which is a loss with nothing unreadable in
        // it.
        `cannot change the type of property "${change.oldName}": the blocks `
        + `using it would lose ${count} stored `
        + `value${count === 1 ? '' : 's'}. Fix or remove those values first, `
        + 'or choose a type that can hold them.',
        'property.definition-change.unconvertible',
        {
          fieldId: change.fieldId,
          name: change.oldName,
          count,
          blockIds: [...lostParents],
        },
      )
    }
  },
})
