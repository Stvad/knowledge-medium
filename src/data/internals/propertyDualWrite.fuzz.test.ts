// @vitest-environment node
/**
 * Stateful fuzz suite for the properties-as-blocks DUAL REPRESENTATION
 * (docs/properties-as-blocks-migration.html §5/§7/§9): in a flipped
 * workspace a property value lives both in the owner's `properties_json`
 * cell and in its `::((fieldId))` field row + value children, and every
 * write path must keep the two telling the same story. Sibling suites fuzz
 * ONE write at a time (`propertyChildrenProcessor.fuzz.test.ts`) and the
 * pure value↔content codec (`propertyChildren.fuzz.test.ts`); this one runs
 * SEQUENCES that mix every writer, several ops per transaction, because the
 * bugs in this area were each a particular ORDER of writers (26c92a687:
 * set-then-unset in one tx resurrected the value; b26fdd94b: the eager path
 * reaped a divergent peer the deferred path keeps; 7a34b5120: the two paths
 * stamped the same child differently).
 *
 * Writers, by how they reach the other representation:
 *  - EAGER cell writes (`tx.setProperty` / `unsetProperty` / `setProperties`,
 *    txEngine.ts) write the children inline, then the cell.
 *  - RAW cell writes (`tx.update({properties})`) write the cell and reconcile
 *    the children against the bag they replaced (txEngine
 *    `writePropertyBagChildren`), as the eager writers do.
 *  - CHILD edits (content, delete, move, reorder, a stray child, a marked
 *    `::` child) write only rows; PROJECT re-derives the owner's cell.
 *  - owner delete/restore (restore runs MATERIALIZE's revival path).
 *  - undo/redo, which replays snapshots with no processor at all.
 *  - SYNC-SHAPED raw `db.writeTransaction` writes (`tx_context.source` NULL,
 *    so no same-tx processor and no parent-liveness trigger): a peer's
 *    duplicate field row, a value edit that arrives without (or with) its
 *    owner's cell, a cell that arrives without its children, a live child
 *    under a tombstone, a peer's subtree delete / partial restore. The
 *    arrival path deliberately does NOT re-project (syncObserver
 *    materialize.ts, "Not repaired here"), so these may leave a pair
 *    incoherent; the suite waives exactly the pairs they touch and checks
 *    that the next LOCAL write to the pair converges it.
 * A case is either `local` (no raw arrivals; undo/redo plus an undo-all /
 * redo-all round trip) or `sync` (raw arrivals; no undo, whose replay over
 * an arrival is the separate #227 question).
 *
 * Oracles, after every transaction:
 *  P  PROJECTION AGREEMENT — for every live block and registered property,
 *     the cell equals the value its live field rows project to. The row
 *     SELECTION is this suite's own SQL (bit + target, live, `(order_key,
 *     id)`); the value-level rules are the pure §9 helpers
 *     (`unionValuesAcrossFieldRows`, `childContentsToEncodedPropertyValue`)
 *     that the codec suite already pins — what P tests is the WIRING: that
 *     every writer above leaves the cell where the children put it.
 *  Q  QUIESCENCE — re-running PROJECT (`reprojectOwnersForRowStates`,
 *     'full') over every field row, and MATERIALIZE
 *     (`materializePropertyChildrenForExistingRow`) over every pair a cell
 *     write just converged, writes nothing (§5 invariant 1, idempotence).
 *     MATERIALIZE is re-run only where a cell write is the last word: a
 *     child edit may legitimately leave a non-canonical spelling (` 1 ` for
 *     1), which projects correctly and which MATERIALIZE would rewrite.
 *  D  no two live field rows for one (owner, property) — except where a
 *     child edit or an arrival could have minted one (a marked `::` child,
 *     a moved row, a peer's field row) and no cell write to that property
 *     has collapsed it since: §9 treats duplicates as a transient conflict
 *     that `upsertFieldRow` folds on the next cell write, not one any
 *     processor repairs on a tree edit.
 *  O  no live row under a missing/tombstoned parent, except rows an
 *     arrival placed there (sync-apply skips the parent-liveness trigger).
 *  I  INTENT — for a pair written only by cell writers in a tx, the cell
 *     ends at the LAST write (absent for an unset). Every eager set claims it,
 *     equal to the cell or not, since it reconciles the children either way.
 *     An unset that removed nothing claims nothing — no user unsets a key the
 *     cell does not show — and neither do raw writes that land back on the
 *     tx-start value, since only their net diff reaches the children
 *     (`claimsIntent`).
 *     Two carve-outs, both the accepted single-pass wrinkle in
 *     propertyChildrenProcessor.ts's docblock (MATERIALIZE diffs the tx's
 *     net bag):
 *       - a raw bag write after the last eager write that reconciled
 *         children is order-blind, so the cell may end at any value written
 *         in the tx (or the start value);
 *       - a pair whose owner ALSO had its children edited in the same tx is
 *         not checked for intent at all — a cell write beats a later
 *         same-tx child edit (MATERIALIZE re-reconciles from the cell), so
 *         "last write" does not hold there either. P still applies.
 *     An owner restored from a tombstone keeps every key the tx did not
 *     write (MATERIALIZE's revival re-materializes the bag rather than
 *     letting PROJECT read the tombstoned children as "unset"), unless an
 *     arrival had already waived the pair, its children were edited while
 *     it was dead, or the tx that deleted it had also raw-written its bag or
 *     edited its children: the processors skip a tombstoned row, so that
 *     divergence was never reconciled, and the revival settles it toward
 *     the children (§5).
 *  A  a rejected transaction (a legal kernel rejection, or MATERIALIZE
 *     refusing a cell value no value child can carry) leaves the db
 *     byte-identical.
 *  U  (local cases) every undo and redo lands exactly on the state recorded
 *     on that side of its tx — rows it created come back only as
 *     tombstones, this layer has no hard delete — with the waivers that
 *     state was checked under; so do undo-all (to the seed) and redo-all.
 *
 * Every op targets rows by (owner, property, index) resolved at run time,
 * so shrinking keeps the remaining ops meaningful. Order-key jitter is the
 * only nondeterminism and `statefulFuzzGuard` pins it; ids come from the
 * test repo's counter, so replays are exact (docs/fuzzing.md).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard } from '@/test/fuzz'
import {
  ChangeScope,
  codecs,
  defineProperty,
  type AnyPropertySchema,
  type BlockData,
  type Tx,
} from '@/data/api'
import { memberCodecOf } from '@/data/api/codecs'
import { kernelValuePresetCoresById } from '@/data/kernelValuePresetCores'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { blockWrites, installBlockWriteCounter } from '@/data/test/blockWriteCounter'
import { createTestRepo } from '@/data/test/createTestRepo'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { assertLegalKernelRejection, drain } from '@/data/test/fuzzKernelHarness'
import { projectedPropertyDefinitionsFacet } from '@/data/facets'
import { keysBetween } from '@/data/orderKey'
import { deleteSubtreeInTx } from '@/data/subtreeDelete'
import {
  childContentsToEncodedPropertyValue,
  encodedPropertyValueToChildContents,
  propertyFieldContent,
  unionValuesAcrossFieldRows,
} from '@/data/propertyChildren'
import type { Repo } from '@/data/repo'
import { jsonValuesEqual } from './jsonCanonical'
import { deriveReferenceColumns } from './referenceTargetProcessor'
import {
  materializePropertyChildrenForExistingRow,
  reprojectOwnersForRowStates,
  type ProjectableRow,
} from './propertyChildrenProcessor'

const WS = 'ws-dual-write-fuzz'
const ROOT = 'root'
const OWNERS = ['o0', 'o1', 'o2'] as const

// ──── universe: one property per codec shape the reconciler branches on ────

const statusSchema = defineProperty<string>('status', {
  codec: codecs.string, defaultValue: '', changeScope: ChangeScope.BlockDefault,
})
const countSchema = defineProperty<number>('count', {
  codec: codecs.number, defaultValue: 0, changeScope: ChangeScope.BlockDefault,
})
const flagSchema = defineProperty<boolean>('flag', {
  codec: codecs.boolean, defaultValue: false, changeScope: ChangeScope.BlockDefault,
})
const relatedSchema = defineProperty<string>('related', {
  codec: codecs.ref(), defaultValue: '', changeScope: ChangeScope.BlockDefault,
})
/** Multi-valued, so sequences reach `reconcileMemberValueChildren` (members
 *  matched by value, surplus reaped, slots permuted). */
const tagsSchema = defineProperty<readonly string[]>('tags', {
  codec: kernelValuePresetCoresById['string-list'].build(),
  defaultValue: [], changeScope: ChangeScope.BlockDefault,
})

const KINDS = ['status', 'count', 'flag', 'related', 'tags'] as const
type Kind = typeof KINDS[number]
const SCHEMAS: Record<Kind, {schema: AnyPropertySchema; fieldId: string}> = {
  status: {schema: statusSchema, fieldId: 'field-status'},
  count: {schema: countSchema, fieldId: 'field-count'},
  flag: {schema: flagSchema, fieldId: 'field-flag'},
  related: {schema: relatedSchema, fieldId: 'field-related'},
  tags: {schema: tagsSchema, fieldId: 'field-tags'},
}
const KIND_BY_FIELD = new Map(KINDS.map(kind => [SCHEMAS[kind].fieldId, kind]))
/** A marked `::` row whose definition does not resolve: not a field row
 *  (§9 condition 3), and — bit set — not a value candidate either. */
const UNKNOWN_FIELD_ID = 'field-unknown'

/** Same shape as the processor's (unexported) lookups — see the identical
 *  hand-built pair in propertyChildrenProcessor.fuzz.test.ts. */
const lookups = {
  resolveFieldSchema: (fieldId: string) => {
    const kind = KIND_BY_FIELD.get(fieldId)
    return kind === undefined ? undefined : SCHEMAS[kind].schema
  },
  resolveNameSchema: (name: string) => {
    const kind = KINDS.find(k => SCHEMAS[k].schema.name === name)
    return kind === undefined ? undefined : {...SCHEMAS[kind].schema, fieldId: SCHEMAS[kind].fieldId}
  },
}

// ──── op vocabulary ────

type ContentSpec =
  | {c: 'value'; kind: Kind; value: unknown}
  /** A valid value spelled non-canonically — projects, but is not what the
   *  encoder would write. */
  | {c: 'padded'; kind: Kind; value: unknown}
  | {c: 'text'; text: string}
  | {c: 'marked'; kind: Kind}
  | {c: 'markedUnknown'}

/** A top-level owner, or (flat §9 recognition: any block hosts field rows)
 *  the `nested`-th value row under it, acting as an owner in its own right. */
type OwnerSel = {top: number; nested?: number}
/** The `pick`-th live field row (any marked row) or value row (an unmarked
 *  child of a marked row) under owner `within` — anywhere when null, or when
 *  that owner has none — chosen among rows that EXIST, so tree edits rarely
 *  resolve to nothing. */
type RowSel = {within: number | null; level: 'field' | 'value'; pick: number}

type LocalOp =
  | {op: 'set'; owner: OwnerSel; kind: Kind; value: unknown}
  | {op: 'unset'; owner: OwnerSel; kind: Kind}
  | {op: 'setMany'; owner: OwnerSel; sets: {kind: Kind; value: unknown}[]; unsets: Kind[]}
  | {op: 'rawBag'; owner: OwnerSel; edits: {kind: Kind; value: unknown; remove: boolean}[]}
  | {op: 'editContent'; row: RowSel; content: ContentSpec}
  | {op: 'deleteRow'; row: RowSel}
  /** Under `dest`'s first field row for `kind` (a value moving between
   *  properties or owners — or, when `row` is the same field row's value, a
   *  reorder), or straight under the owner when it has none. */
  | {op: 'moveRow'; row: RowSel; dest: {owner: OwnerSel; kind: Kind}; pos: 'first' | 'last'}
  /** To the first or last slot among its own siblings — for a list's value
   *  row, a reorder of the list. */
  | {op: 'reorderRow'; row: RowSel; pos: 'first' | 'last'}
  | {op: 'addChild'; parent: RowSel | {owner: OwnerSel}; content: ContentSpec; pos: 'first' | 'last'}
  /** The `pick`-th LIVE top owner. */
  | {op: 'deleteOwner'; pick: number}
  /** The `pick`-th TOMBSTONED top owner. */
  | {op: 'restoreOwner'; pick: number}

type RawOp =
  | {op: 'rawDupField'; top: number; kind: Kind; values: ContentSpec[]; key: 'first' | 'last' | 'tie'; peerCell: boolean}
  | {op: 'rawContent'; row: RowSel; content: ContentSpec; withCell: boolean}
  | {op: 'rawDelete'; row: RowSel; subtree: boolean; withCell: boolean}
  | {op: 'rawCell'; top: number; kind: Kind; value: unknown; remove: boolean}
  /** A live row arriving under the `pick`-th row tombstoned here — a deleted
   *  top owner's when `atOwner` and one is dead — with `values` under it: a
   *  value under a reaped field row, or a peer's property under a deleted
   *  owner. */
  | {op: 'rawOrphan'; pick: number; atOwner: boolean; content: ContentSpec; values: ContentSpec[]}
  | {op: 'rawDeleteOwner'; pick: number}
  | {op: 'rawRestoreOwner'; pick: number}

const LOCAL_OPS = [
  'set', 'unset', 'setMany', 'rawBag', 'editContent', 'deleteRow', 'moveRow', 'reorderRow', 'addChild',
  'deleteOwner', 'restoreOwner',
] as const satisfies readonly LocalOp['op'][]
const RAW_OPS = [
  'rawDupField', 'rawContent', 'rawDelete', 'rawCell', 'rawOrphan', 'rawDeleteOwner', 'rawRestoreOwner',
] as const satisfies readonly RawOp['op'][]

type TxSpec = {t: 'batch'; ops: LocalOp[]} | {t: 'undo'} | {t: 'redo'} | {t: 'raw'; op: RawOp}
type Mode = 'local' | 'sync'

// ──── arbitraries ────

const finiteArb = fc.double({noNaN: true, noDefaultInfinity: true}).filter(n => !Object.is(n, -0))
const REF_POOL = ['o0', 'o1', ROOT, 'gone1'] as const
const KIND_ARB = fc.constantFrom(...KINDS)
const TOP_ARB = fc.nat(OWNERS.length - 1)

const valueArb = (kind: Kind): fc.Arbitrary<unknown> => {
  switch (kind) {
    case 'status': return fc.oneof(
      {weight: 4, arbitrary: fc.string({maxLength: 6})},
      // Strings that look like machinery or like another codec's value.
      {weight: 1, arbitrary: fc.constantFrom('', ' a ', '((o0))', '[[ax]]', '::((field-count))', 'true', '7')},
    )
    case 'count': return fc.oneof(fc.integer({min: -3, max: 3}), finiteArb)
    case 'flag': return fc.boolean()
    case 'related': return fc.constantFrom(...REF_POOL)
    // Repeats and empties on purpose: multiplicity is part of a list's
    // value, and an empty list is a value rather than an absent key.
    case 'tags': return fc.array(fc.constantFrom('a', 'b', 'c'), {maxLength: 3})
  }
}
/** One value-child's worth: a whole scalar, or one list member. */
const memberArb = (kind: Kind): fc.Arbitrary<unknown> =>
  kind === 'tags' ? fc.constantFrom('a', 'b', 'c', 'd') : valueArb(kind)

/** Every case has a HOT owner and property most ops aim at: blind targets
 *  over 3 owners × 5 properties seldom meet, and the bugs this suite hunts
 *  need several writers on ONE pair, often in one tx. */
interface Focus {top: number; kind: Kind}

/** `tight` aims nearly every op at the hot pair — for the ops of one
 *  multi-op tx, where several writers on ONE key is the point. */
const opArbs = ({top, kind}: Focus, tight = false) => {
  const hotKind = fc.oneof({weight: tight ? 8 : 3, arbitrary: fc.constant(kind)}, {weight: 2, arbitrary: KIND_ARB})
  const hotTop = fc.oneof({weight: tight ? 8 : 3, arbitrary: fc.constant(top)}, {weight: 1, arbitrary: TOP_ARB})
  const owner: fc.Arbitrary<OwnerSel> = fc.oneof(
    {weight: 8, arbitrary: hotTop.map(t => ({top: t}))},
    {weight: 1, arbitrary: fc.record({top: hotTop, nested: fc.nat(3)})},
  )
  const row: fc.Arbitrary<RowSel> = fc.record({
    within: fc.oneof({weight: 4, arbitrary: hotTop}, {weight: 1, arbitrary: fc.constant(null)}),
    level: fc.oneof({weight: 1, arbitrary: fc.constant('field' as const)}, {weight: 2, arbitrary: fc.constant('value' as const)}),
    pick: fc.nat(5),
  })
  const content: fc.Arbitrary<ContentSpec> = fc.oneof(
    {weight: 6, arbitrary: hotKind.chain(k => memberArb(k).map(value => ({c: 'value' as const, kind: k, value})))},
    {weight: 1, arbitrary: hotKind.chain(k => memberArb(k).map(value => ({c: 'padded' as const, kind: k, value})))},
    {weight: 2, arbitrary: fc.string({maxLength: 5}).map(text => ({c: 'text' as const, text}))},
    {weight: 2, arbitrary: hotKind.map(k => ({c: 'marked' as const, kind: k}))},
    {weight: 1, arbitrary: fc.constant({c: 'markedUnknown' as const})},
  )
  /** Content for a row that should mostly stay a value of `k`. */
  const valueContent = (k: Kind): fc.Arbitrary<ContentSpec> => fc.oneof(
    {weight: 4, arbitrary: memberArb(k).map(value => ({c: 'value' as const, kind: k, value}))},
    {weight: 1, arbitrary: content},
  )
  const pos = fc.constantFrom('first' as const, 'last' as const)
  const ownerPick = fc.nat(OWNERS.length - 1)

  const local: fc.Arbitrary<LocalOp> = fc.oneof(
    {weight: 6, arbitrary: fc.record({owner, kind: hotKind}).chain(({owner: o, kind: k}) =>
      valueArb(k).map(value => ({op: 'set' as const, owner: o, kind: k, value})))},
    {weight: 2, arbitrary: fc.record({op: fc.constant('unset' as const), owner, kind: hotKind})},
    {weight: 2, arbitrary: fc.record({
      op: fc.constant('setMany' as const),
      owner,
      sets: fc.array(hotKind.chain(k => valueArb(k).map(value => ({kind: k, value}))), {maxLength: 3}),
      unsets: fc.array(hotKind, {maxLength: 2}),
    })},
    {weight: 3, arbitrary: fc.record({
      op: fc.constant('rawBag' as const),
      owner,
      edits: fc.array(hotKind.chain(k => fc.record({
        kind: fc.constant(k), value: valueArb(k), remove: fc.boolean(),
      })), {minLength: 1, maxLength: 3}),
    })},
    {weight: 3, arbitrary: row.chain(r => fc.record({
      op: fc.constant('editContent' as const), row: fc.constant(r),
      content: r.level === 'value' ? hotKind.chain(valueContent) : content,
    }))},
    {weight: 2, arbitrary: fc.record({op: fc.constant('deleteRow' as const), row})},
    {weight: 3, arbitrary: fc.record({
      op: fc.constant('moveRow' as const), row, dest: fc.record({owner, kind: hotKind}), pos,
    })},
    {weight: 2, arbitrary: fc.record({op: fc.constant('reorderRow' as const), row, pos})},
    {weight: 2, arbitrary: fc.record({
      op: fc.constant('addChild' as const),
      parent: fc.oneof(row, fc.record({owner})),
      content,
      pos,
    })},
    {weight: 1, arbitrary: fc.record({op: fc.constant('deleteOwner' as const), pick: ownerPick})},
    // Heavier than delete: a restore only lands once an owner is dead.
    {weight: 2, arbitrary: fc.record({op: fc.constant('restoreOwner' as const), pick: ownerPick})},
  )

  const raw: fc.Arbitrary<RawOp> = fc.oneof(
    {weight: 3, arbitrary: fc.record({top: hotTop, kind: hotKind}).chain(({top: t, kind: k}) => fc.record({
      op: fc.constant('rawDupField' as const), top: fc.constant(t), kind: fc.constant(k),
      values: fc.array(valueContent(k), {maxLength: 2}),
      key: fc.constantFrom('first' as const, 'last' as const, 'tie' as const),
      peerCell: fc.boolean(),
    }))},
    {weight: 3, arbitrary: row.chain(r => fc.record({
      op: fc.constant('rawContent' as const), row: fc.constant(r),
      content: r.level === 'value' ? hotKind.chain(valueContent) : content,
      withCell: fc.boolean(),
    }))},
    {weight: 2, arbitrary: fc.record({
      op: fc.constant('rawDelete' as const), row, subtree: fc.boolean(), withCell: fc.boolean(),
    })},
    {weight: 2, arbitrary: fc.record({top: hotTop, kind: hotKind}).chain(({top: t, kind: k}) => fc.record({
      op: fc.constant('rawCell' as const), top: fc.constant(t), kind: fc.constant(k),
      value: valueArb(k), remove: fc.boolean(),
    }))},
    // Mostly a peer's whole property (a marked row with its values) arriving
    // under a deleted owner — the shape a later restore has to reconcile.
    {weight: 2, arbitrary: hotKind.chain(k => fc.record({
      op: fc.constant('rawOrphan' as const),
      pick: fc.nat(5),
      atOwner: fc.oneof({weight: 3, arbitrary: fc.constant(true)}, {weight: 1, arbitrary: fc.constant(false)}),
      content: fc.oneof(
        {weight: 2, arbitrary: fc.constant<ContentSpec>({c: 'marked', kind: k})},
        {weight: 1, arbitrary: content},
      ),
      values: fc.array(valueContent(k), {maxLength: 2}),
    }))},
    {weight: 2, arbitrary: fc.record({op: fc.constant('rawDeleteOwner' as const), pick: ownerPick})},
    {weight: 3, arbitrary: fc.record({op: fc.constant('rawRestoreOwner' as const), pick: ownerPick})},
  )
  return {local, raw}
}

const txArb = (mode: Mode, focus: Focus): fc.Arbitrary<TxSpec> => {
  const {local, raw} = opArbs(focus)
  const {local: tightLocal} = opArbs(focus, true)
  const batch: fc.Arbitrary<TxSpec> = fc.oneof(
    {weight: 1, arbitrary: local.map(op => ({t: 'batch' as const, ops: [op]}))},
    // Multi-op txs are where same-tx interleavings (eager vs deferred, cell vs
    // children) live, so their ops crowd onto the hot pair.
    {weight: 1, arbitrary: fc.array(tightLocal, {minLength: 2, maxLength: 4}).map(ops => ({t: 'batch' as const, ops}))},
  )
  return mode === 'local'
    ? fc.oneof(
      {weight: 10, arbitrary: batch},
      // A redo lands only straight after an undo, so the two are heavy.
      {weight: 2, arbitrary: fc.constant({t: 'undo' as const})},
      {weight: 2, arbitrary: fc.constant({t: 'redo' as const})},
    )
    : fc.oneof(
      {weight: 7, arbitrary: batch},
      {weight: 4, arbitrary: raw.map(op => ({t: 'raw' as const, op}))},
    )
}

const caseArb = fc.record({
  mode: fc.constantFrom<Mode>('local', 'sync'),
  focus: fc.record({top: TOP_ARB, kind: KIND_ARB}),
}).chain(({mode, focus}) => fc.record({
  mode: fc.constant(mode),
  // Long enough to accumulate state worth editing: an op aimed at rows
  // that do not exist yet resolves to nothing.
  txs: fc.array(txArb(mode, focus), {minLength: 4, maxLength: 16}),
  prngSeed: fc.integer({min: 1, max: 2 ** 31 - 2}),
}))

// ──── shared db ────

let sharedDb: TestDb
beforeAll(async () => {
  sharedDb = await createTestDb()
  await installBlockWriteCounter(sharedDb.db)
})
const guard = statefulFuzzGuard()
afterAll(async () => {
  await sharedDb.cleanup()
})

const seedWorkspace = async (): Promise<Repo> => {
  await sharedDb.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, ?, ?, 1, 1, 'none', NULL, 'children')`,
    [WS, 'ws', 'user-1'],
  )
  const {repo} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  repo.setActiveWorkspaceId(WS)
  for (const kind of KINDS) {
    const {schema, fieldId} = SCHEMAS[kind]
    repo.setRuntimeContributions(
      projectedPropertyDefinitionsFacet,
      `test-${schema.name}-definition`,
      [{
        metadata: {
          fieldId, workspaceId: WS, createdAt: 1, name: schema.name,
          changeScope: schema.changeScope, hidden: false, origin: 'user' as const,
        },
        schema,
      }],
      {workspaceId: WS},
    )
  }
  await repo.tx(async tx => {
    await tx.create({id: ROOT, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'root'})
    const keys = keysBetween(null, null, OWNERS.length)
    for (const [i, id] of OWNERS.entries()) {
      await tx.create({id, workspaceId: WS, parentId: ROOT, orderKey: keys[i]!, content: id})
    }
  }, {scope: ChangeScope.BlockDefault})
  repo.undoManagerFor(WS).clear()
  return repo
}

// ──── db reads ────

interface Row {
  id: string
  parent_id: string | null
  order_key: string
  content: string
  deleted: number
  is_field_form: number | null
  reference_target_id: string | null
  properties_json: string
}

interface DbState {
  byId: Map<string, Row>
  /** LIVE children per parent, in `(order_key, id)` order. */
  liveChildren: Map<string, Row[]>
}

const readState = async (): Promise<DbState> => {
  const rows = await sharedDb.db.getAll<Row>(
    `SELECT id, parent_id, order_key, content, deleted, is_field_form, reference_target_id, properties_json
       FROM blocks WHERE workspace_id = ? ORDER BY order_key, id`,
    [WS],
  )
  const byId = new Map<string, Row>()
  const liveChildren = new Map<string, Row[]>()
  for (const row of rows) {
    byId.set(row.id, row)
    if (row.deleted !== 0 || row.parent_id === null) continue
    const siblings = liveChildren.get(row.parent_id)
    if (siblings) siblings.push(row)
    else liveChildren.set(row.parent_id, [row])
  }
  return {byId, liveChildren}
}

const bagOf = (row: Row | undefined): Record<string, unknown> =>
  row === undefined ? {} : JSON.parse(row.properties_json) as Record<string, unknown>

const liveFieldRows = (state: DbState, ownerId: string, fieldId: string): Row[] =>
  (state.liveChildren.get(ownerId) ?? [])
    .filter(child => child.is_field_form === 1 && child.reference_target_id === fieldId)

/** A field row's live value rows: its children that are not field rows. */
const valueRows = (state: DbState, fieldRow: Row): Row[] =>
  (state.liveChildren.get(fieldRow.id) ?? []).filter(child => child.is_field_form !== 1)

/** What `ownerId`'s cell must hold for `kind`, from its live children —
 *  `undefined` for "key unset". */
const projectFromChildren = (state: DbState, ownerId: string, kind: Kind): unknown => {
  const {schema, fieldId} = SCHEMAS[kind]
  const fieldRows = liveFieldRows(state, ownerId, fieldId)
  if (fieldRows.length === 0) return undefined
  const perFieldRow = fieldRows.map(fieldRow => valueRows(state, fieldRow))
  return childContentsToEncodedPropertyValue(
    schema, unionValuesAcrossFieldRows(schema, perFieldRow).map(value => value.content), undefined)
}

const sameValue = (a: unknown, b: unknown): boolean =>
  a === undefined || b === undefined ? a === b : jsonValuesEqual(a, b)

const fullSnapshot = async (): Promise<SnapRow[]> =>
  sharedDb.db.getAll<SnapRow>(
    `SELECT id, parent_id, order_key, content, properties_json, references_json, deleted,
            reference_target_id, is_field_form
       FROM blocks ORDER BY id`,
  )
type SnapRow = Record<string, unknown> & {id: string; deleted: number}

const lastRowEvent = async (): Promise<number> =>
  (await sharedDb.db.get<{n: number}>('SELECT COALESCE(MAX(id), 0) AS n FROM row_events')).n

const writeCount = (): Promise<number> => blockWrites(sharedDb.db)

// ──── content + selection helpers ────

const contentOf = (kind: Kind, member: unknown): string => {
  const {schema} = SCHEMAS[kind]
  try {
    const encoded = schema.codec.encode(kind === 'tags' ? [member] : member)
    return encodedPropertyValueToChildContents(schema, encoded)[0] ?? ''
  } catch {
    return String(member)
  }
}

const resolveContent = (spec: ContentSpec): string => {
  switch (spec.c) {
    case 'value': return contentOf(spec.kind, spec.value)
    case 'padded': return ` ${contentOf(spec.kind, spec.value)} `
    case 'text': return spec.text
    case 'marked': return propertyFieldContent(SCHEMAS[spec.kind].fieldId)
    case 'markedUnknown': return propertyFieldContent(UNKNOWN_FIELD_ID)
  }
}

const isLive = async (tx: Tx, id: string): Promise<boolean> => {
  const row = await tx.get(id)
  return row !== null && !row.deleted
}

const fieldRowsIn = async (tx: Tx, ownerId: string, kind: Kind) =>
  (await tx.childrenOf(ownerId, undefined))
    .filter(child => child.isFieldForm === true && child.referenceTargetId === SCHEMAS[kind].fieldId)

const memberRowsIn = async (tx: Tx, ownerId: string, kind: Kind): Promise<BlockData[]> => {
  const rows: BlockData[] = []
  for (const fieldRow of await fieldRowsIn(tx, ownerId, kind)) {
    rows.push(...(await tx.childrenOf(fieldRow.id, undefined)).filter(child => child.isFieldForm !== true))
  }
  return rows
}

const LIST_KINDS: ReadonlySet<Kind> = new Set(KINDS.filter(kind => memberCodecOf(SCHEMAS[kind].schema.codec) !== undefined))

/** Runs a cell write on `ownerId` and returns what it saw of each list kind in
 *  `kinds`. Every cell writer reconciles the children against the bag it
 *  replaced (txEngine `writePropertyBagChildren`). */
const recordWrite = async (
  tx: Tx, ownerId: string, kinds: readonly Kind[], write: () => Promise<void>,
): Promise<Map<Kind, Saw>> => {
  const lists = [...new Set(kinds)].filter(kind => LIST_KINDS.has(kind))
  const cell = (await tx.get(ownerId))!.properties
  const before = new Map<Kind, BlockData[]>()
  for (const kind of lists) before.set(kind, await memberRowsIn(tx, ownerId, kind))
  await write()
  const saw = new Map<Kind, Saw>()
  for (const kind of lists) {
    const after = await memberRowsIn(tx, ownerId, kind)
    const held = before.get(kind)!
    saw.set(kind, {
      held: membersOfRows(kind, held),
      previous: cell[SCHEMAS[kind].schema.name],
      rowIds: new Set([...held, ...after].map(row => row.id)),
    })
  }
  return saw
}

/** Live rows strictly under `rootId`, depth-first in sibling order. */
const subtreeIn = async (tx: Tx, rootId: string): Promise<BlockData[]> => {
  const out: BlockData[] = []
  const stack = [rootId]
  while (stack.length > 0) {
    const children = await tx.childrenOf(stack.pop()!, undefined)
    out.push(...children)
    for (const child of [...children].reverse()) stack.push(child.id)
  }
  return out
}

/** The rows a `RowSel` level means, in the order given: any marked row, or
 *  an unmarked child of one. Shared by the local and the raw resolvers. */
const rowsAtLevel = <R extends {id: string; parentId: string | null; marked: boolean}>(
  rows: readonly R[],
  level: RowSel['level'],
): R[] => {
  const marked = new Set(rows.filter(r => r.marked).map(r => r.id))
  return level === 'field'
    ? rows.filter(r => r.marked)
    : rows.filter(r => !r.marked && r.parentId !== null && marked.has(r.parentId))
}

const pickFrom = <T>(items: readonly T[], pick: number): T | null =>
  items.length === 0 ? null : items[pick % items.length]!

const levelRowsIn = async (tx: Tx, rootId: string, level: RowSel['level']): Promise<string[]> =>
  rowsAtLevel(
    (await subtreeIn(tx, rootId)).map(r => ({id: r.id, parentId: r.parentId, marked: r.isFieldForm === true})),
    level,
  ).map(r => r.id)

const resolveOwner = async (tx: Tx, sel: OwnerSel): Promise<string | null> => {
  const top = OWNERS[sel.top]!
  if (!(await isLive(tx, top))) return null
  if (sel.nested === undefined) return top
  return pickFrom(await levelRowsIn(tx, top, 'value'), sel.nested)
}

const resolveRow = async (tx: Tx, sel: RowSel): Promise<string | null> => {
  const scoped = sel.within === null ? [] : await levelRowsIn(tx, OWNERS[sel.within]!, sel.level)
  const rows = scoped.length > 0 ? scoped : await levelRowsIn(tx, ROOT, sel.level)
  return pickFrom(rows, sel.pick)
}

/** The `pick`-th top owner whose liveness is `live`. */
const pickTop = async (tx: Tx, pick: number, live: boolean): Promise<string | null> => {
  const matching: string[] = []
  for (const id of OWNERS) {
    const row = await tx.get(id)
    if (row !== null && row.deleted !== live) matching.push(id)
  }
  return pickFrom(matching, pick)
}

/** An order key at `pos` among `parentId`'s live children. */
const keyAt = async (tx: Tx, parentId: string, pos: 'first' | 'last', excludeId?: string): Promise<string> => {
  const siblings = (await tx.childrenOf(parentId, undefined)).filter(s => s.id !== excludeId)
  if (siblings.length === 0) return keysBetween(null, null, 1)[0]!
  return pos === 'first'
    ? keysBetween(null, siblings[0]!.orderKey, 1)[0]!
    : keysBetween(siblings.at(-1)!.orderKey, null, 1)[0]!
}

/** `id` and every ancestor above it, up to the root. */
const lineage = async (tx: Tx, id: string): Promise<string[]> => {
  const out: string[] = []
  const seen = new Set<string>()
  let cursor: string | null = id
  while (cursor !== null) {
    if (seen.has(cursor)) throw new Error(`cycle through ${cursor} in the lineage of ${id}`)
    seen.add(cursor)
    out.push(cursor)
    cursor = (await tx.get(cursor))?.parentId ?? null
  }
  return out
}

// ──── waivers: what arrivals and tree edits are allowed to leave behind ────

interface Waivers {
  /** `${owner}|${fieldId}` whose cell an arrival left out of step with its
   *  children (the arrival path never re-projects). */
  proj: Set<string>
  /** `${owner}|${fieldId}` that may hold duplicate field rows. */
  dup: Set<string>
  /** Row ids an arrival left live under a tombstone. */
  orphans: Set<string>
  /** `${owner}|${fieldId}` of a tombstoned owner whose cell and children for
   *  that property were never reconciled: the owner died in a tx that also
   *  wrote the pair through a deferred path (a raw bag write or a child edit —
   *  eager writes keep the two in step), or a child edit or an arrival
   *  reached it while the owner was dead. A revival settles such a pair
   *  toward the children, so its key may move. Cleared when the owner comes
   *  back. */
  unsettled: Set<string>
}
const pairKey = (ownerId: string, fieldId: string): string => `${ownerId}|${fieldId}`
/** Every pair of `ownerId` — only for a write that genuinely affects them
 *  all, like an owner restored ahead of its field rows. */
const waiveOwner = (set: Set<string>, ownerId: string): void => {
  for (const kind of KINDS) set.add(pairKey(ownerId, SCHEMAS[kind].fieldId))
}

const isRegisteredField = (fieldId: string | null | undefined): fieldId is string =>
  fieldId !== null && fieldId !== undefined && KIND_BY_FIELD.has(fieldId)

/** The derived columns `content` gets, exactly as DERIVE (and the arrival
 *  processor) computes them. */
const derivedColumns = async (content: string): Promise<{target: string | null; isFieldForm: number | null}> => {
  const derived = await deriveReferenceColumns(content, WS, {aliasTargetId: async () => null})
  return {target: derived.targetId ?? null, isFieldForm: derived.isFieldForm ? 1 : null}
}

/** The registered property `content` marks a row as a field row of — null for
 *  an unmarked row, and for a marked one whose target resolves to no
 *  definition (§9 condition 3: not a field row at all). Read from the CONTENT,
 *  not the bit, which is only stamped at the end of the tx. */
const markedFieldId = async (content: string): Promise<string | null> => {
  const {target, isFieldForm} = await derivedColumns(content)
  return isFieldForm === 1 && isRegisteredField(target) ? target : null
}

/** The pairs whose projection reads `row`: as a field row of its parent, or as
 *  a value of its parent field row. */
const pairsReading = (
  state: DbState,
  row: Pick<Row, 'parent_id' | 'is_field_form' | 'reference_target_id'>,
  /** Count a value under a TOMBSTONED field row too — the pairs it will feed
   *  if a revival brings that row back. */
  throughDeadParent = false,
): string[] => {
  if (row.parent_id === null) return []
  // A field row needs only its parent's id — which may be a row the same
  // arrival is still inserting, absent from `state`.
  if (row.is_field_form === 1) {
    return isRegisteredField(row.reference_target_id) ? [pairKey(row.parent_id, row.reference_target_id)] : []
  }
  const parent = state.byId.get(row.parent_id)
  return parent !== undefined && (throughDeadParent || parent.deleted === 0)
    && parent.is_field_form === 1 && parent.parent_id !== null
    && isRegisteredField(parent.reference_target_id)
    ? [pairKey(parent.parent_id, parent.reference_target_id)]
    : []
}

// ──── one local transaction ────

const ABSENT = undefined
/** One cell write, and whether it reached the children. Every eager SET does —
 *  it reconciles them even when the cell already holds its value — so only an
 *  unset that removed nothing and a raw write that left the cell as it found
 *  it claim nothing: either leaves the key as the earlier writes (or the
 *  processors) decide, and a user can not unset a key the cell does not show. */
type Ev = {cls: 'E' | 'R'; value: unknown; wrote: boolean; saw?: Saw}

/** What a cell write saw of one list key: the members its rows `held` and the
 *  cell it replaced (`previous` — as of the write, not at tx start). `rowIds`
 *  are the member rows under the owner before or after it; a row that arrives
 *  later was never its to remove. */
type Saw = {held: string[]; previous: unknown; rowIds: ReadonlySet<string>}

/** Whether a key's cell writes in one tx claim its outcome. An eager write
 *  that wrote reconciled the children itself. Raw writes reach the children
 *  only through MATERIALIZE's NET diff, so raw writes that land back on the
 *  tx-start value claim nothing — the key is then the children's. */
const claimsIntent = (evs: readonly Ev[], startValue: unknown): boolean =>
  evs.some(ev => ev.cls === 'E' && ev.wrote) || rawMovedCell(evs, startValue)

/** Whether the tx's raw writes reach the children: MATERIALIZE diffs the bag
 *  the WRITERS left against the tx-start bag. Read it from the writes, not the
 *  committed cell — PROJECT may move the cell afterwards (a revived owner's
 *  live field rows win), and that move is no cell write. */
const rawMovedCell = (evs: readonly Ev[], startValue: unknown): boolean =>
  evs.some(ev => ev.cls === 'R' && ev.wrote) && !sameValue(evs.at(-1)!.value, startValue)

interface TxLog {
  /** owner → cell key → cell writes, in order. */
  events: Map<string, Map<string, Ev[]>>
  /** Rows some child edit in this tx reached (the edited rows and their
   *  ancestors, before and after a move) — for what is about the ROW: whether
   *  it died unsettled. */
  childTouched: Set<string>
  /** Pairs whose projection a child edit in this tx changed — the grain the
   *  intent and convergence exemptions apply at. */
  childPairs: Set<string>
  /** Pairs a child edit may have handed a NEW field row. */
  dupRisk: Set<string>
  /** Top owners this tx subtree-deleted — the ones it also restored came
   *  back from a tombstone the tx itself made. */
  deletedOwners: Set<string>
}

/** The last eager write that reconciled children, or -1. */
const lastEagerWrite = (evs: readonly Ev[]): number => {
  for (let i = evs.length - 1; i >= 0; i--) {
    const ev = evs[i]!
    if (ev.cls === 'E' && ev.wrote) return i
  }
  return -1
}

/** A raw bag write after the last eager write that reconciled children: from
 *  then on only MATERIALIZE's NET diff reaches the children, so the key's
 *  outcome is order-blind (the accepted wrinkle in propertyChildrenProcessor.ts's
 *  docblock). A later eager write that writes settles the key again. */
const orderBlind = (evs: readonly Ev[]): boolean => {
  const last = lastEagerWrite(evs)
  return last >= 0 && evs.slice(last + 1).some(ev => ev.cls === 'R' && ev.wrote)
}

const addEvent = (log: TxLog, ownerId: string, name: string, ev: Ev): void => {
  let byName = log.events.get(ownerId)
  if (!byName) log.events.set(ownerId, byName = new Map())
  const evs = byName.get(name)
  if (evs) evs.push(ev)
  else byName.set(name, [ev])
}
const touch = async (log: TxLog, tx: Tx, id: string): Promise<void> => {
  for (const id_ of await lineage(tx, id)) log.childTouched.add(id_)
}

/** `pairsReading`'s twin over the open tx, for a row placed under `parentId`
 *  with `content` — marking read from content, since a bit written earlier in
 *  this tx is only stamped at its end. */
const pairsReadingIn = async (tx: Tx, parentId: string | null, content: string): Promise<string[]> => {
  if (parentId === null) return []
  const {target, isFieldForm} = await derivedColumns(content)
  if (isFieldForm === 1) return isRegisteredField(target) ? [pairKey(parentId, target)] : []
  const parent = await tx.get(parentId)
  if (parent === null || parent.deleted || parent.parentId === null) return []
  const parentField = await markedFieldId(parent.content)
  return parentField === null ? [] : [pairKey(parent.parentId, parentField)]
}

/** Records the pairs a child edit changes: those reading the row where it was
 *  and where it ends up. */
const touchPairs = async (
  log: TxLog, tx: Tx, placements: readonly {parentId: string | null; content: string}[],
): Promise<void> => {
  for (const {parentId, content} of placements) {
    for (const key of await pairsReadingIn(tx, parentId, content)) log.childPairs.add(key)
  }
}

const encodeFor = (kind: Kind, value: unknown): unknown => SCHEMAS[kind].schema.codec.encode(value)

const applyLocalOp = async (tx: Tx, op: LocalOp, log: TxLog): Promise<boolean> => {
  switch (op.op) {
    case 'set': {
      const owner = await resolveOwner(tx, op.owner)
      if (owner === null) return false
      const {schema} = SCHEMAS[op.kind]
      const saw = await recordWrite(tx, owner, [op.kind], () => tx.setProperty(owner, schema, op.value))
      addEvent(log, owner, schema.name, {cls: 'E', value: encodeFor(op.kind, op.value), wrote: true, saw: saw.get(op.kind)})
      return true
    }
    case 'unset': {
      const owner = await resolveOwner(tx, op.owner)
      if (owner === null) return false
      const {schema} = SCHEMAS[op.kind]
      const stored = (await tx.get(owner))!.properties[schema.name]
      const saw = await recordWrite(tx, owner, [op.kind], () => tx.unsetProperty(owner, schema))
      addEvent(log, owner, schema.name, {cls: 'E', value: ABSENT, wrote: stored !== undefined, saw: saw.get(op.kind)})
      return true
    }
    case 'setMany': {
      const owner = await resolveOwner(tx, op.owner)
      if (owner === null) return false
      const before = (await tx.get(owner))!.properties
      const saw = await recordWrite(tx, owner, [...op.sets.map(({kind}) => kind), ...op.unsets], () => tx.setProperties(owner, {
        set: op.sets.map(({kind, value}) => ({schema: SCHEMAS[kind].schema, value})),
        unset: op.unsets.map(kind => SCHEMAS[kind].schema),
      }))
      // Sets first, then unsets — an unset wins over a set of the same key.
      const unset = new Set(op.unsets.map(kind => SCHEMAS[kind].schema.name))
      const after = {...before}
      for (const {kind, value} of op.sets) {
        const name = SCHEMAS[kind].schema.name
        if (!unset.has(name)) after[name] = encodeFor(kind, value)
      }
      for (const name of unset) delete after[name]
      // Every surviving set reconciles its children; the unsets act only when
      // the batch changes the cell.
      for (const {kind} of op.sets) {
        const name = SCHEMAS[kind].schema.name
        if (!unset.has(name)) addEvent(log, owner, name, {cls: 'E', value: after[name], wrote: true, saw: saw.get(kind)})
      }
      const wrote = !jsonValuesEqual(before, after)
      for (const kind of new Set(op.unsets)) {
        addEvent(log, owner, SCHEMAS[kind].schema.name, {cls: 'E', value: ABSENT, wrote, saw: saw.get(kind)})
      }
      return true
    }
    case 'rawBag': {
      const owner = await resolveOwner(tx, op.owner)
      if (owner === null) return false
      const bag = {...(await tx.get(owner))!.properties}
      const evs: {kind: Kind; ev: Ev}[] = []
      for (const {kind, value, remove} of op.edits) {
        const name = SCHEMAS[kind].schema.name
        const next = remove ? ABSENT : encodeFor(kind, value)
        const wrote = !sameValue(bag[name], next)
        if (remove) delete bag[name]
        else bag[name] = next
        evs.push({kind, ev: {cls: 'R', value: next, wrote}})
      }
      const saw = await recordWrite(tx, owner, op.edits.map(({kind}) => kind), () => tx.update(owner, {properties: bag}))
      for (const {kind, ev} of evs) addEvent(log, owner, SCHEMAS[kind].schema.name, {...ev, saw: saw.get(kind)})
      return true
    }
    case 'editContent': {
      const id = await resolveRow(tx, op.row)
      if (id === null) return false
      await touch(log, tx, id)
      const row = (await tx.get(id))!
      const content = resolveContent(op.content)
      await touchPairs(log, tx, [row, {parentId: row.parentId, content}])
      const fieldId = await markedFieldId(content)
      if (fieldId !== null) log.dupRisk.add(pairKey(row.parentId!, fieldId))
      await tx.update(id, {content})
      return true
    }
    case 'deleteRow': {
      const id = await resolveRow(tx, op.row)
      if (id === null) return false
      await touch(log, tx, id)
      await touchPairs(log, tx, [(await tx.get(id))!])
      await deleteSubtreeInTx(tx, id)
      return true
    }
    case 'moveRow': {
      const id = await resolveRow(tx, op.row)
      if (id === null) return false
      const destOwner = await resolveOwner(tx, op.dest.owner)
      if (destOwner === null) return false
      const destParent = (await fieldRowsIn(tx, destOwner, op.dest.kind))[0]?.id ?? destOwner
      await touch(log, tx, id)
      await touch(log, tx, destParent)
      const moved = (await tx.get(id))!
      await touchPairs(log, tx, [moved, {parentId: destParent, content: moved.content}])
      const fieldId = await markedFieldId(moved.content)
      if (fieldId !== null) log.dupRisk.add(pairKey(destParent, fieldId))
      await tx.move(id, {parentId: destParent, orderKey: await keyAt(tx, destParent, op.pos, id)})
      return true
    }
    case 'reorderRow': {
      const id = await resolveRow(tx, op.row)
      if (id === null) return false
      const row = (await tx.get(id))!
      const parentId = row.parentId!
      await touch(log, tx, id)
      await touchPairs(log, tx, [row])
      await tx.move(id, {parentId, orderKey: await keyAt(tx, parentId, op.pos, id)})
      return true
    }
    case 'addChild': {
      const parent = 'owner' in op.parent
        ? await resolveOwner(tx, op.parent.owner)
        : await resolveRow(tx, op.parent)
      if (parent === null) return false
      await touch(log, tx, parent)
      const content = resolveContent(op.content)
      await touchPairs(log, tx, [{parentId: parent, content}])
      const fieldId = await markedFieldId(content)
      if (fieldId !== null) log.dupRisk.add(pairKey(parent, fieldId))
      await tx.create({workspaceId: WS, parentId: parent, orderKey: await keyAt(tx, parent, op.pos), content})
      return true
    }
    case 'deleteOwner': {
      const owner = await pickTop(tx, op.pick, true)
      if (owner === null) return false
      await deleteSubtreeInTx(tx, owner)
      log.deletedOwners.add(owner)
      return true
    }
    case 'restoreOwner': {
      const owner = await pickTop(tx, op.pick, false)
      if (owner === null) return false
      await tx.restore(owner)
      return true
    }
  }
}

/** Legal outcomes for a tx built from blind ops: the kernel's typed
 *  rejections (a move into a descendant, a tombstoned parent, …), and
 *  MATERIALIZE refusing a cell value no value child can carry
 *  (`undecodableCellValueError`) — a string that does not survive the
 *  content round trip reaches it through either cell writer. */
const assertLegalRejection = (e: unknown, desc: string): void => {
  if (e instanceof Error && e.message.startsWith('Cannot materialize property')) return
  assertLegalKernelRejection(e, desc)
}

// ──── raw (sync-shaped) writes ────

type Lock = Parameters<Parameters<TestDb['db']['writeTransaction']>[0]>[0]
let rawSeq = 0

/** Inserts one peer row. A field row may duplicate one already there. Under
 *  a LIVE parent the arrival wrote no cell for the pairs it lands in, so they
 *  are waived; under a tombstoned one nothing checks them until a revival,
 *  which must reconcile them (or, for a raw restore, waives the owner). */
const rawInsert = async (
  lock: Lock, state: DbState, waivers: Waivers, parentId: string, orderKey: string, content: string,
): Promise<string> => {
  const id = `peer-${++rawSeq}`
  const {target, isFieldForm} = await derivedColumns(content)
  const pairs = pairsReading(state, {parent_id: parentId, is_field_form: isFieldForm, reference_target_id: target})
  // A parent missing from `state` is one this same arrival just inserted.
  const parentLive = state.byId.get(parentId)?.deleted !== 1
  if (!parentLive) {
    const row = {parent_id: parentId, is_field_form: isFieldForm, reference_target_id: target}
    for (const key of pairsReading(state, row, true)) waivers.unsettled.add(key)
  }
  for (const key of pairs) {
    if (parentLive) waivers.proj.add(key)
    if (isFieldForm === 1) waivers.dup.add(key)
  }
  await lock.execute(
    `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
                         created_at, updated_at, created_by, updated_by, deleted, reference_target_id, is_field_form)
     VALUES (?, ?, ?, ?, ?, '{}', '[]', 1, 1, 'peer', 'peer', 0, ?, ?)`,
    [id, WS, parentId, orderKey, content, target, isFieldForm],
  )
  return id
}

const rawSetCell = async (lock: Lock, ownerId: string, name: string, value: unknown): Promise<void> => {
  const row = await lock.get<{properties_json: string}>('SELECT properties_json FROM blocks WHERE id = ?', [ownerId])
  const bag = JSON.parse(row.properties_json) as Record<string, unknown>
  if (value === undefined) delete bag[name]
  else bag[name] = value
  await lock.execute('UPDATE blocks SET properties_json = ?, updated_at = updated_at + 1 WHERE id = ?',
    [JSON.stringify(bag), ownerId])
}

/** A peer's PROJECT for the pairs its write touched: rewrite those cell keys
 *  from the children. Returns the pairs it rewrote — a tombstoned owner's
 *  are left for its revival. */
const rawReproject = async (lock: Lock, pairs: readonly string[]): Promise<string[]> => {
  const state = await readStateIn(lock)
  const rewritten: string[] = []
  for (const key of pairs) {
    const [ownerId, fieldId] = key.split('|') as [string, string]
    const owner = state.byId.get(ownerId)
    if (owner === undefined || owner.deleted) continue
    const kind = KIND_BY_FIELD.get(fieldId)!
    await rawSetCell(lock, ownerId, SCHEMAS[kind].schema.name, projectFromChildren(state, ownerId, kind))
    rewritten.push(key)
  }
  return rewritten
}

/** Where a raw write that moved `pairs` leaves their cells: rewritten by the
 *  peer's own PROJECT — back in step, whatever an earlier arrival left — or
 *  waived as out of step. */
const settleRawPairs = async (lock: Lock, waivers: Waivers, pairs: readonly string[], withCell: boolean): Promise<void> => {
  if (!withCell) {
    for (const key of pairs) waivers.proj.add(key)
    return
  }
  for (const key of await rawReproject(lock, pairs)) waivers.proj.delete(key)
}

const readStateIn = async (lock: Lock): Promise<DbState> => {
  const rows = await lock.getAll<Row>(
    `SELECT id, parent_id, order_key, content, deleted, is_field_form, reference_target_id, properties_json
       FROM blocks WHERE workspace_id = ? ORDER BY order_key, id`,
    [WS],
  )
  const byId = new Map<string, Row>()
  const liveChildren = new Map<string, Row[]>()
  for (const row of rows) {
    byId.set(row.id, row)
    if (row.deleted !== 0 || row.parent_id === null) continue
    const siblings = liveChildren.get(row.parent_id)
    if (siblings) siblings.push(row)
    else liveChildren.set(row.parent_id, [row])
  }
  return {byId, liveChildren}
}

/** `resolveRow`'s twin over a raw read: the same subtree walk and fallback. */
const rawRowOf = (state: DbState, sel: RowSel): Row | null => {
  const levelRows = (rootId: string): Row[] => {
    const rows: Row[] = []
    const stack = state.byId.get(rootId)?.deleted === 0 ? [rootId] : []
    while (stack.length > 0) {
      const children = state.liveChildren.get(stack.pop()!) ?? []
      rows.push(...children)
      for (const child of [...children].reverse()) stack.push(child.id)
    }
    return rowsAtLevel(rows.map(r => ({...r, parentId: r.parent_id, marked: r.is_field_form === 1})), sel.level)
  }
  const scoped = sel.within === null ? [] : levelRows(OWNERS[sel.within]!)
  return pickFrom(scoped.length > 0 ? scoped : levelRows(ROOT), sel.pick)
}

const rawPickTop = (state: DbState, pick: number, live: boolean): string | null =>
  pickFrom(OWNERS.filter(id => (state.byId.get(id)!.deleted === 0) === live), pick)

const subtreeIds = (state: DbState, rootId: string): string[] => {
  const out: string[] = []
  const stack = [rootId]
  while (stack.length > 0) {
    const id = stack.pop()!
    out.push(id)
    for (const row of state.byId.values()) if (row.parent_id === id) stack.push(row.id)
  }
  return out
}

/** Applies one arrival; false when it found nothing to write. */
const applyRawOp = async (op: RawOp, waivers: Waivers): Promise<boolean> => {
  let wrote = false
  await sharedDb.db.writeTransaction(async lock => {
    const state = await readStateIn(lock)
    wrote = await applyRawOpIn(lock, state, op, waivers)
  })
  return wrote
}

const applyRawOpIn = async (lock: Lock, state: DbState, op: RawOp, waivers: Waivers): Promise<boolean> => {
  switch (op.op) {
    case 'rawDupField': {
      // A peer that minted its own field row for the same property.
      const ownerId = OWNERS[op.top]!
      const owner = state.byId.get(ownerId)!
      if (owner.deleted) return false
      const {fieldId, schema} = SCHEMAS[op.kind]
      const siblings = state.liveChildren.get(ownerId) ?? []
      const existing = liveFieldRows(state, ownerId, fieldId)
      const orderKey = op.key === 'tie' && existing.length > 0
        ? existing[0]!.order_key
        : op.key === 'first' && siblings.length > 0
          ? keysBetween(null, siblings[0]!.order_key, 1)[0]!
          : keysBetween(siblings.at(-1)?.order_key ?? null, null, 1)[0]!
      const fieldRowId = await rawInsert(lock, state, waivers, ownerId, orderKey, propertyFieldContent(fieldId))
      const contents = op.values.map(resolveContent)
      const keys = keysBetween(null, null, Math.max(contents.length, 1))
      for (const [i, content] of contents.entries()) await rawInsert(lock, state, waivers, fieldRowId, keys[i]!, content)
      if (op.peerCell) {
        // The peer's own cell: what ITS children project to, alone.
        await rawSetCell(lock, ownerId, schema.name, childContentsToEncodedPropertyValue(schema, contents, undefined))
      }
      // `rawInsert` already waived the pair; the peer's cell, when it
      // arrives too, says what only ITS field row projects to.
      return true
    }
    case 'rawContent': {
      const row = rawRowOf(state, op.row)
      if (row === null) return false
      const content = resolveContent(op.content)
      const {target, isFieldForm} = await derivedColumns(content)
      await lock.execute(
        `UPDATE blocks SET content = ?, reference_target_id = ?, is_field_form = ?, updated_at = updated_at + 1
          WHERE id = ?`,
        [content, target, isFieldForm, row.id],
      )
      // The pairs that read the row before the edit, and the ones that read
      // it after — a value can turn into a field row and back.
      const after = pairsReading(state, {parent_id: row.parent_id, is_field_form: isFieldForm, reference_target_id: target})
      if (isFieldForm === 1) for (const key of after) waivers.dup.add(key)
      await settleRawPairs(lock, waivers, [...new Set([...pairsReading(state, row), ...after])], op.withCell)
      return true
    }
    case 'rawDelete': {
      const row = rawRowOf(state, op.row)
      if (row === null) return false
      const ids = op.subtree ? subtreeIds(state, row.id) : [row.id]
      for (const id of ids) await lock.execute('UPDATE blocks SET deleted = 1, updated_at = updated_at + 1 WHERE id = ?', [id])
      if (!op.subtree) {
        for (const child of state.liveChildren.get(row.id) ?? []) waivers.orphans.add(child.id)
      }
      await settleRawPairs(lock, waivers, pairsReading(state, row), op.withCell)
      return true
    }
    case 'rawCell': {
      const ownerId = OWNERS[op.top]!
      const {schema, fieldId} = SCHEMAS[op.kind]
      await rawSetCell(lock, ownerId, schema.name, op.remove ? undefined : encodeFor(op.kind, op.value))
      waivers.proj.add(pairKey(ownerId, fieldId))
      return true
    }
    case 'rawOrphan': {
      const dead = [...state.byId.values()].filter(r => r.deleted !== 0)
      const deadOwners = dead.filter(r => (OWNERS as readonly string[]).includes(r.id))
      const parent = pickFrom(op.atOwner && deadOwners.length > 0 ? deadOwners : dead, op.pick)
      if (parent === null) return false
      const id = await rawInsert(lock, state, waivers, parent.id, keysBetween(null, null, 1)[0]!, resolveContent(op.content))
      waivers.orphans.add(id)
      const keys = keysBetween(null, null, Math.max(op.values.length, 1))
      for (const [i, value] of op.values.entries()) {
        await rawInsert(lock, state, waivers, id, keys[i]!, resolveContent(value))
      }
      return true
    }
    case 'rawDeleteOwner': {
      // A peer's subtree delete, arriving whole.
      const ownerId = rawPickTop(state, op.pick, true)
      if (ownerId === null) return false
      for (const id of subtreeIds(state, ownerId)) {
        await lock.execute('UPDATE blocks SET deleted = 1, updated_at = updated_at + 1 WHERE id = ? AND deleted = 0', [id])
      }
      return true
    }
    case 'rawRestoreOwner': {
      // A peer's restore of the owner, arriving ahead of the field rows its
      // revival wrote.
      const ownerId = rawPickTop(state, op.pick, false)
      if (ownerId === null) return false
      await lock.execute('UPDATE blocks SET deleted = 0, updated_at = updated_at + 1 WHERE id = ?', [ownerId])
      waiveOwner(waivers.proj, ownerId)
      return true
    }
  }
}

// ──── non-vacuity bookkeeping (read by the canary at the bottom) ────

const stats = {
  applied: new Map<string, number>(),
  skipped: new Map<string, number>(),
  raw: new Map<string, number>(),
  /** Mid-sequence undo / redo steps that acted. */
  undoRedo: new Map<string, number>(),
  /** Cases run — what the coverage assertions are sized by. */
  cases: 0,
  committed: 0,
  rejected: 0,
  intentChecked: 0,
  orderBlind: 0,
  /** Intent checks a list write met by keeping members its cell never showed. */
  unseenMembersKept: 0,
  rematerialized: 0,
  dupObserved: 0,
  projectedPresent: 0,
  restoredKeysChecked: 0,
  /** …of which the key held a value before the restore. */
  restoredValuesChecked: 0,
  liveFieldRowsAtRevival: 0,
  /** Owners deleted and restored inside one tx that the intent check reached. */
  sameTxRevivals: 0,
}
const bump = (counts: Map<string, number>, key: string): void => {
  counts.set(key, (counts.get(key) ?? 0) + 1)
}
const resetStats = (): void => {
  for (const counts of [stats.applied, stats.skipped, stats.raw, stats.undoRedo]) counts.clear()
  stats.cases = stats.committed = stats.rejected = stats.intentChecked = stats.orderBlind = stats.unseenMembersKept = 0
  stats.rematerialized = stats.dupObserved = stats.projectedPresent = stats.restoredKeysChecked = 0
  stats.liveFieldRowsAtRevival = stats.restoredValuesChecked = stats.sameTxRevivals = 0
}

// ──── oracles ────

/** P, D, O over the whole workspace, then Q. */
const checkState = async (
  repo: Repo,
  waivers: Waivers,
  rematerialize: ReadonlyMap<string, ReadonlySet<string>>,
  label: string,
): Promise<void> => {
  const state = await readState()

  for (const row of state.byId.values()) {
    if (row.deleted !== 0 || row.parent_id === null) continue
    const parent = state.byId.get(row.parent_id)
    if ((parent === undefined || parent.deleted !== 0) && !waivers.orphans.has(row.id)) {
      expect.fail(`${label}: O — live ${row.id} under ${parent === undefined ? 'missing' : 'tombstoned'} parent ${row.parent_id}`)
    }
  }

  const projectRows: ProjectableRow[] = []
  for (const owner of state.byId.values()) {
    if (owner.deleted !== 0) continue
    const bag = bagOf(owner)
    for (const kind of KINDS) {
      const {schema, fieldId} = SCHEMAS[kind]
      const key = pairKey(owner.id, fieldId)
      const fieldRows = liveFieldRows(state, owner.id, fieldId)
      if (fieldRows.length > 1) stats.dupObserved++
      if (fieldRows.length > 1 && !waivers.dup.has(key)) {
        expect.fail(`${label}: D — ${owner.id} has ${fieldRows.length} live field rows for "${schema.name}": ${fieldRows.map(r => r.id).join(', ')}`)
      }
      if (waivers.proj.has(key)) continue
      const projected = projectFromChildren(state, owner.id, kind)
      if (projected !== undefined) stats.projectedPresent++
      if (!sameValue(bag[schema.name], projected)) {
        expect.fail(`${label}: P — ${owner.id}.${schema.name}: cell ${JSON.stringify(bag[schema.name])} ≠ children ${JSON.stringify(projected)}`)
      }
      for (const fieldRow of fieldRows) {
        projectRows.push({
          id: fieldRow.id, parentId: owner.id, workspaceId: WS,
          referenceTargetId: fieldId, isFieldForm: true,
        })
      }
    }
  }

  const writesBefore = await writeCount()
  await repo.tx(async tx => {
    for (const [ownerId, names] of rematerialize) {
      const owner = await tx.get(ownerId)
      if (owner === null || owner.deleted) continue
      stats.rematerialized += names.size
      await materializePropertyChildrenForExistingRow(tx, owner, lookups, [...names])
    }
    await reprojectOwnersForRowStates(tx, projectRows, lookups, 'full')
  }, {scope: ChangeScope.BlockDefault})
  // "Writes nothing" is literal: an identical rewrite counts as surely as a
  // changed one.
  expect(await writeCount(), `${label}: Q — re-running MATERIALIZE/PROJECT must write nothing`).toBe(writesBefore)
}

/** A list value's members as comparable keys; a non-list reads as no members. */
const memberKeys = (value: unknown): string[] =>
  (Array.isArray(value) ? value : []).map(member => JSON.stringify(member))

/** Member keys `a` less `b`, with multiplicity. */
const keysMinus = (a: readonly string[], b: readonly string[]): string[] => {
  const left = [...a]
  for (const key of b) {
    const at = left.indexOf(key)
    if (at >= 0) left.splice(at, 1)
  }
  return left
}

/** `a` less `b`, member by member with multiplicity. */
const membersMinus = (a: unknown, b: unknown): string[] => keysMinus(memberKeys(a), memberKeys(b))

/** The member keys `rows` encode for `kind`. */
const membersOfRows = (kind: Kind, rows: readonly {content: string}[]): string[] =>
  memberKeys(childContentsToEncodedPropertyValue(SCHEMAS[kind].schema, rows.map(row => row.content), undefined))

/** The (owner, field) pair a row's parent is, or `elsewhere`. */
const placementUnder = (parent: {is_field_form: number | null; parent_id: string | null; reference_target_id: string | null} | undefined): string =>
  parent?.is_field_form === 1 && parent.parent_id !== null && parent.reference_target_id !== null
    ? pairKey(parent.parent_id, parent.reference_target_id)
    : 'elsewhere'

/** Where each row this tx created was first placed, replayed from the tx's own
 *  `row_events` — every writer's, processors at commit included. */
const placementsCreated = async (start: DbState, sinceEvent: number): Promise<Map<string, string>> => {
  type Snap = {parentId: string | null; isFieldForm: boolean; referenceTargetId: string | null}
  const asRow = (snap: Snap) => ({parent_id: snap.parentId, is_field_form: snap.isFieldForm ? 1 : null, reference_target_id: snap.referenceTargetId})
  const running = new Map([...start.byId.values()].map(row => [row.id, row as Parameters<typeof placementUnder>[0]]))
  const created = new Map<string, string>()
  const events = await sharedDb.db.getAll<{block_id: string; kind: string; after_json: string | null}>(
    'SELECT block_id, kind, after_json FROM row_events WHERE id > ? ORDER BY id', [sinceEvent])
  for (const event of events) {
    if (event.after_json === null) continue
    const after = asRow(JSON.parse(event.after_json) as Snap)
    if (event.kind === 'create' && !created.has(event.block_id)) {
      created.set(event.block_id, placementUnder(after.parent_id === null ? undefined : running.get(after.parent_id)))
    }
    running.set(event.block_id, after)
  }
  return created
}

/** The (owner, field) pair a member row sat under when this tx first placed
 *  it: its tx-start pair, else where it was created. */
const firstPlacement = (start: DbState, created: ReadonlyMap<string, string>, id: string): string | undefined => {
  const was = start.byId.get(id)
  if (was === undefined) return created.get(id)
  return placementUnder(was.parent_id === null ? undefined : start.byId.get(was.parent_id))
}

/** Member rows that arrived under (`ownerId`, `kind`) after the write that saw
 *  `saw`: first placed under another pair, and not under this one when that
 *  write ran. A duplicate fold moves them in with the loser's field row
 *  (`collapseDuplicateValueChild`). A row first placed under this pair — one
 *  the write removed and something brought back — never counts. */
const rowsArrived = (end: DbState, start: DbState, created: ReadonlyMap<string, string>, ownerId: string, kind: Kind, saw: Saw): Row[] => {
  const pair = pairKey(ownerId, SCHEMAS[kind].fieldId)
  return liveFieldRows(end, ownerId, SCHEMAS[kind].fieldId)
    .flatMap(fieldRow => valueRows(end, fieldRow))
    .filter(row => {
      if (saw.rowIds.has(row.id)) return false
      const first = firstPlacement(start, created, row.id)
      return first !== undefined && first !== pair
    })
}

/** Members a list write keeps beyond what it wrote: it removes only members
 *  the cell it replaced held, so of the members its rows `held` it keeps those
 *  that neither `previous` nor the write named — rows less max(written,
 *  previous), member by member — plus rows that `arrived` after it. */
interface KeptPool {held: string[]; previous: unknown; arrived: string[]}
const keptBeyond = (pool: KeptPool, written: unknown): string[] => [
  ...keysMinus(keysMinus(pool.held, memberKeys(pool.previous)), membersMinus(written, pool.previous)),
  ...pool.arrived,
]

/** What the key's last cell write that wrote saw, plus rows that arrived after
 *  it. A scalar key carries no `Saw` and keeps nothing. */
const keptPool = (
  evs: readonly Ev[], start: DbState, end: DbState, created: ReadonlyMap<string, string>, ownerId: string, kind: Kind,
): KeptPool => {
  const saw = evs.findLast(ev => ev.wrote)?.saw
  if (saw === undefined) return {held: [], previous: undefined, arrived: []}
  return {held: saw.held, previous: saw.previous, arrived: membersOfRows(kind, rowsArrived(end, start, created, ownerId, kind, saw))}
}

/** `sub` appears in `list` in order, other members allowed between. */
const isSubsequence = (sub: readonly unknown[], list: readonly unknown[]): boolean => {
  let at = 0
  for (const member of list) {
    if (at < sub.length && sameValue(member, sub[at])) at++
  }
  return at === sub.length
}

/** A list write removes only members the cell it replaced held, so a member
 *  row the cell never showed survives it and folds into the cell
 *  (`ReconcileOptions.previous`). The cell then holds every member written, in
 *  the order written, plus only members it kept ({@link keptBeyond}). */
const keepsOnlyUnseenMembers = (actual: unknown, written: unknown, kept: KeptPool): boolean => {
  if (!Array.isArray(actual) || !Array.isArray(written)) return false
  if (!isSubsequence(written, actual)) return false
  return keysMinus(membersMinus(actual, written), keptBeyond(kept, written)).length === 0
}

/** I — the cell ends where the tx's cell writes put it. */
const checkIntent = (
  log: TxLog,
  start: DbState,
  end: DbState,
  created: ReadonlyMap<string, string>,
  waivers: Waivers,
  label: string,
): void => {
  const startBags = new Map([...start.byId.values()].map(row => [row.id, bagOf(row)]))
  for (const owner of end.byId.values()) {
    if (owner.deleted !== 0) continue
    const deadAtStart = start.byId.get(owner.id)?.deleted === 1
    if (!deadAtStart && !log.deletedOwners.has(owner.id)) continue
    if (!deadAtStart) stats.sameTxRevivals++
    const byName = log.events.get(owner.id)
    // Exempt: a key this tx wrote, or one a child edit in it changed.
    const written = (name: string): boolean =>
      claimsIntent(byName?.get(name) ?? [], startBags.get(owner.id)?.[name])
      || log.childPairs.has(pairKey(owner.id, lookups.resolveNameSchema(name)!.fieldId))
    // A field row already live when its owner came back carries the
    // children's word, so the revival takes no value from the cell into it —
    // whatever else is unsettled about the owner. A value moved over from a
    // folded duplicate existed before; a minted one did not. An owner this tx
    // deleted came back with no live field row: its delete took them all.
    for (const kind of KINDS) {
      const {schema, fieldId} = SCHEMAS[kind]
      if (!deadAtStart || written(schema.name)) continue
      for (const fieldRow of liveFieldRows(end, owner.id, fieldId)) {
        if (start.byId.get(fieldRow.id)?.deleted !== 0) continue
        stats.liveFieldRowsAtRevival++
        for (const value of valueRows(end, fieldRow)) {
          if (start.byId.get(value.id) === undefined) {
            expect.fail(`${label}: I — restoring ${owner.id} minted ${JSON.stringify(value.content)} into the live ${schema.name} field row ${fieldRow.id}`)
          }
        }
      }
    }
    for (const kind of KINDS) {
      const {schema, fieldId} = SCHEMAS[kind]
      const key = pairKey(owner.id, fieldId)
      if (written(schema.name) || waivers.proj.has(key) || waivers.unsettled.has(key)) continue
      stats.restoredKeysChecked++
      const before = startBags.get(owner.id)?.[schema.name]
      if (before !== undefined) stats.restoredValuesChecked++
      if (!sameValue(bagOf(owner)[schema.name], before)) {
        expect.fail(`${label}: I — restoring ${owner.id} changed untouched ${schema.name}: ${JSON.stringify(before)} → ${JSON.stringify(bagOf(owner)[schema.name])}`)
      }
    }
  }
  for (const [ownerId, byName] of log.events) {
    const owner = end.byId.get(ownerId)
    if (owner === undefined || owner.deleted !== 0) continue
    const bag = bagOf(owner)
    for (const [name, evs] of byName) {
      const actual = bag[name]
      if (!claimsIntent(evs, startBags.get(ownerId)?.[name])) continue
      // A cell write beats a later same-tx child edit of its pair (the
      // order-blind wrinkle), so "last write" claims nothing there.
      if (log.childPairs.has(pairKey(ownerId, lookups.resolveNameSchema(name)!.fieldId))) continue
      const blind = orderBlind(evs)
      stats.intentChecked++
      const kind = KIND_BY_FIELD.get(lookups.resolveNameSchema(name)!.fieldId)!
      const kept = keptPool(evs, start, end, created, ownerId, kind)
      if (blind) {
        stats.orderBlind++
        const candidates = [startBags.get(ownerId)?.[name], ...evs.map(ev => ev.value)]
        if (!candidates.some(c => sameValue(c, actual) || keepsOnlyUnseenMembers(actual, c, kept))) {
          expect.fail(`${label}: I — ${ownerId}.${name} = ${JSON.stringify(actual)}, none of the values written in this tx`)
        }
      } else if (!sameValue(actual, evs.at(-1)!.value)) {
        if (!keepsOnlyUnseenMembers(actual, evs.at(-1)!.value, kept)) {
          expect.fail(`${label}: I — ${ownerId}.${name} = ${JSON.stringify(actual)}, last write was ${JSON.stringify(evs.at(-1)!.value)}`)
        }
        stats.unseenMembersKept++
      }
    }
  }
}

/** Drops waivers the state no longer needs. A duplicate waiver says a pair
 *  MAY hold two field rows, and an orphan waiver that a row MAY sit live under
 *  a tombstone; once neither is so, any later duplicate or orphan has to come
 *  from a write that waives it again. */
const pruneWaivers = (state: DbState, waivers: Waivers): void => {
  for (const key of [...waivers.dup]) {
    const [ownerId, fieldId] = key.split('|') as [string, string]
    if (liveFieldRows(state, ownerId, fieldId).length <= 1) waivers.dup.delete(key)
  }
  for (const id of [...waivers.orphans]) {
    const row = state.byId.get(id)
    const parent = row?.parent_id == null ? undefined : state.byId.get(row.parent_id)
    if (row === undefined || row.deleted !== 0 || parent?.deleted === 0) waivers.orphans.delete(id)
  }
}

/** What the suite knows on each side of one undo entry. The undo manager
 *  keeps one entry per tx that wrote (no `groupId` here merges two), so a
 *  stack of these walks in step with it, and an undo or redo lands on a state
 *  this suite already checked — with the waivers it was checked under. */
interface Replayable {
  before: {waivers: Waivers; snapshot: SnapRow[]}
  after: {waivers: Waivers; snapshot: SnapRow[]}
}
interface UndoMirror {done: Replayable[]; undone: Replayable[]}

const cloneWaivers = (waivers: Waivers): Waivers => ({
  proj: new Set(waivers.proj),
  dup: new Set(waivers.dup),
  orphans: new Set(waivers.orphans),
  unsettled: new Set(waivers.unsettled),
})
const assignWaivers = (target: Waivers, source: Waivers): void => {
  for (const key of ['proj', 'dup', 'orphans', 'unsettled'] as const) {
    target[key].clear()
    for (const item of source[key]) target[key].add(item)
  }
}

/** An undo or redo restores every row of the state it returns to
 *  byte-identical, and can only TOMBSTONE a row created since — this layer has
 *  no hard delete, so a row a later, undone tx created stays as a tombstone. */
const expectReplayedTo = async (rows: readonly SnapRow[], label: string): Promise<void> => {
  const now = new Map((await fullSnapshot()).map(row => [row.id, row]))
  const ids = new Set(rows.map(row => row.id))
  for (const row of rows) expect(now.get(row.id), `${label}: restores ${row.id}`).toEqual(row)
  for (const row of now.values()) {
    if (!ids.has(row.id)) expect(row.deleted, `${label}: ${row.id}, created since, is tombstoned`).toBe(1)
  }
}

/** The pairs PROJECT re-projected in 'full' mode at the end of a committed
 *  local tx, so their cells agree with their children whatever an arrival
 *  left: every pair that reads a row whose watched columns changed (before
 *  and after the change — PROJECT's own collection), plus a revived row's own
 *  field rows. Owners live at the end only. */
const reprojectedPairs = (start: DbState, end: DbState): string[] => {
  const pairs = new Set<string>()
  for (const after of end.byId.values()) {
    const before = start.byId.get(after.id)
    if (before !== undefined && before.content === after.content && before.parent_id === after.parent_id
      && before.order_key === after.order_key && before.deleted === after.deleted
      && before.is_field_form === after.is_field_form
      && before.reference_target_id === after.reference_target_id) continue
    for (const row of [before, after]) {
      if (row !== undefined) for (const key of pairsReading(end, row)) pairs.add(key)
    }
    if (before?.deleted === 1 && after.deleted === 0) {
      for (const child of end.liveChildren.get(after.id) ?? []) {
        if (child.is_field_form === 1 && isRegisteredField(child.reference_target_id)) {
          pairs.add(pairKey(after.id, child.reference_target_id))
        }
      }
    }
  }
  return [...pairs].filter(key => end.byId.get(key.split('|')[0]!)?.deleted === 0)
}

const runBatch = async (
  repo: Repo, ops: LocalOp[], waivers: Waivers, mirror: UndoMirror | null, label: string,
): Promise<void> => {
  const start = await readState()
  const startSnapshot = await fullSnapshot()
  const startBags = new Map([...start.byId.values()].map(row => [row.id, bagOf(row)]))
  const waiversBefore = cloneWaivers(waivers)
  const writesBefore = await lastRowEvent()
  const log: TxLog = {events: new Map(), childTouched: new Set(), childPairs: new Set(), dupRisk: new Set(), deletedOwners: new Set()}
  // Counted only once the tx commits: a rolled-back op reached no oracle.
  const outcomes: [string, boolean][] = []
  try {
    await repo.tx(async tx => {
      for (const op of ops) outcomes.push([op.op, await applyLocalOp(tx, op, log)])
    }, {scope: ChangeScope.BlockDefault})
    stats.committed++
    for (const [op, applied] of outcomes) bump(applied ? stats.applied : stats.skipped, op)
  } catch (e) {
    stats.rejected++
    assertLegalRejection(e, `${label} ${JSON.stringify(ops)}`)
    expect(await fullSnapshot(), `${label}: A — a rejected tx must leave no trace`).toEqual(startSnapshot)
    await checkState(repo, waivers, new Map(), label)
    return
  }

  const end = await readState()
  checkIntent(log, start, end, await placementsCreated(start, writesBefore), waivers, label)
  for (const row of end.byId.values()) {
    const stayedDead = row.deleted !== 0 && start.byId.get(row.id)?.deleted === 1
    // Back, or just died: either way its pairs are decided afresh. A death
    // leaves unsettled exactly the pairs a deferred writer reached first; an
    // owner that stayed dead keeps its waivers and gains the pairs a child
    // edit reached under it, which PROJECT skipped for the same reason.
    if (!stayedDead) for (const kind of KINDS) waivers.unsettled.delete(pairKey(row.id, SCHEMAS[kind].fieldId))
    if (row.deleted === 0) continue
    for (const [name, evs] of log.events.get(row.id) ?? []) {
      if (evs.some(ev => ev.cls === 'R' && ev.wrote)) {
        waivers.unsettled.add(pairKey(row.id, lookups.resolveNameSchema(name)!.fieldId))
      }
    }
    for (const key of log.childPairs) {
      if (key.startsWith(`${row.id}|`)) waivers.unsettled.add(key)
    }
  }

  for (const key of log.dupRisk) waivers.dup.add(key)
  // A cell write that reached the children converges its pair — it folds
  // duplicate field rows and rewrites the children from the cell — unless a
  // child edit in the same tx could have handed the pair a row the write
  // never saw (a marked row's bit is only stamped at the end of the tx).
  const converged = new Map<string, Set<string>>()
  for (const [ownerId, byName] of log.events) {
    const owner = end.byId.get(ownerId)
    if (owner === undefined || owner.deleted !== 0) continue
    for (const [name, evs] of byName) {
      if (log.childPairs.has(pairKey(ownerId, lookups.resolveNameSchema(name)!.fieldId))) continue
      const eager = lastEagerWrite(evs) >= 0 && !orderBlind(evs)
      const raw = rawMovedCell(evs, startBags.get(ownerId)?.[name])
      if (!eager && !raw) continue
      let names = converged.get(ownerId)
      if (!names) converged.set(ownerId, names = new Set())
      names.add(name)
      const fieldId = lookups.resolveNameSchema(name)!.fieldId
      waivers.proj.delete(pairKey(ownerId, fieldId))
      waivers.dup.delete(pairKey(ownerId, fieldId))
    }
  }
  for (const key of reprojectedPairs(start, end)) waivers.proj.delete(key)
  pruneWaivers(end, waivers)
  // The undo manager records one entry per tx that wrote; mirror it before
  // the quiescence check, which writes nothing either way.
  if (mirror !== null && await lastRowEvent() > writesBefore) {
    mirror.done.push({
      before: {waivers: waiversBefore, snapshot: startSnapshot},
      after: {waivers: cloneWaivers(waivers), snapshot: await fullSnapshot()},
    })
    mirror.undone.length = 0
  }
  await checkState(repo, waivers, converged, label)
}

const runCase = async ({mode, txs}: {mode: Mode; txs: TxSpec[]}): Promise<void> => {
  stats.cases++
  await resetTestDb(sharedDb.db)
  rawSeq = 0
  const repo = await seedWorkspace()
  // The test scope releases Repos only after the whole property, so each
  // case releases its own before the next one resets the shared db.
  try {
    await runSequence(repo, mode, txs)
  } finally {
    await releaseTestRepos([repo])
  }
}

const runSequence = async (repo: Repo, mode: Mode, txs: TxSpec[]): Promise<void> => {
  const seedRows = await fullSnapshot()
  const waivers: Waivers = {proj: new Set(), dup: new Set(), orphans: new Set(), unsettled: new Set()}
  const mirror: UndoMirror | null = mode === 'local' ? {done: [], undone: []} : null

  for (const [i, spec] of txs.entries()) {
    const label = `tx ${i} (${spec.t})`
    switch (spec.t) {
      case 'batch':
        await runBatch(repo, spec.ops, waivers, mirror, label)
        break
      case 'undo': {
        const entry = mirror!.done.at(-1)
        expect(await repo.undo(), `${label}: undo acts iff a tx is left to undo`).toBe(entry !== undefined)
        if (entry === undefined) break
        bump(stats.undoRedo, 'undo')
        mirror!.undone.push(mirror!.done.pop()!)
        await expectReplayedTo(entry.before.snapshot, `${label}: U`)
        assignWaivers(waivers, entry.before.waivers)
        await checkState(repo, waivers, new Map(), label)
        break
      }
      case 'redo': {
        const entry = mirror!.undone.at(-1)
        expect(await repo.redo(), `${label}: redo acts iff a tx is left to redo`).toBe(entry !== undefined)
        if (entry === undefined) break
        bump(stats.undoRedo, 'redo')
        mirror!.done.push(mirror!.undone.pop()!)
        await expectReplayedTo(entry.after.snapshot, `${label}: U — redo`)
        assignWaivers(waivers, entry.after.waivers)
        await checkState(repo, waivers, new Map(), label)
        break
      }
      case 'raw':
        if (await applyRawOp(spec.op, waivers)) bump(stats.raw, spec.op.op)
        pruneWaivers(await readState(), waivers)
        await checkState(repo, waivers, new Map(), `${label} ${spec.op.op}`)
        break
    }
  }

  if (mirror === null) return
  // U — the whole sequence unwinds and replays. Redo-all re-applies every
  // entry left on either stack, so it ends where the earliest-undone entry
  // still waiting for a redo ends — or, with none, where the sequence did.
  const finalSnapshot = await fullSnapshot()
  await drain(() => repo.undo())
  await expectReplayedTo(seedRows, 'U — undo-all')
  await drain(() => repo.redo())
  const last = mirror.undone[0] ?? mirror.done.at(-1)
  await expectReplayedTo(last?.after.snapshot ?? finalSnapshot, 'U — redo-all')
  if (last !== undefined) assignWaivers(waivers, last.after.waivers)
  await checkState(repo, waivers, new Map(), 'after redo-all')
}

describe('properties-as-blocks dual representation under mixed writer sequences', () => {
  it('cell and children agree after every tx; cell writes land; processors stay quiescent', async () => {
    resetStats()
    await fc.assert(
      fc.asyncProperty(caseArb, ({mode, txs, prngSeed}) =>
        guard.run(prngSeed, () => runCase({mode, txs}))),
      fuzzParams(30),
    )
    // A time budget resolves fc.assert without awaiting the case in flight;
    // its counters are not final until it settles.
    await guard.barrier()
    // Non-vacuity (docs/fuzzing.md §8), over the sample the property just
    // ran: every op resolves against whatever rows exist when it runs, so a
    // generator drift that left, say, value-row edits nothing to target would
    // keep the property green while testing nothing. Sized by the cases that
    // actually ran: the fixed smoke sample reaches every common shape, and a
    // random one has to be large enough that a writer it never reached is
    // drift rather than chance — so a short replay or `FUZZ_RUNS` triage run
    // reports only property failures.
    const env = process.env
    const smokeSample = !env.FUZZ_TIME_MS && !env.FUZZ_RUNS && !env.FUZZ_SEED && !env.FUZZ_PATH
    if (!smokeSample && stats.cases < 200) return
    const summary = JSON.stringify(stats, (_, v: unknown) => v instanceof Map ? Object.fromEntries(v) : v)
    for (const op of LOCAL_OPS) {
      expect(stats.applied.get(op) ?? 0, `local op "${op}" committed — ${summary}`).toBeGreaterThan(0)
    }
    for (const op of RAW_OPS) {
      expect(stats.raw.get(op) ?? 0, `raw op "${op}" wrote — ${summary}`).toBeGreaterThan(0)
    }
    for (const step of ['undo', 'redo']) {
      expect(stats.undoRedo.get(step) ?? 0, `a mid-sequence ${step} acted — ${summary}`).toBeGreaterThan(0)
    }
    expect(stats.rejected, `A — a rejected tx was rolled back and checked — ${summary}`).toBeGreaterThan(0)
    expect(stats.intentChecked, 'I checks').toBeGreaterThan(0)
    expect(stats.rematerialized, 'Q MATERIALIZE re-runs').toBeGreaterThan(0)
    expect(stats.projectedPresent, 'P compared a present value').toBeGreaterThan(0)
    expect(stats.dupObserved, 'D saw a duplicate field row').toBeGreaterThan(0)
    expect(stats.restoredKeysChecked, 'I checked a restored owner').toBeGreaterThan(0)
    expect(stats.sameTxRevivals, 'I checked an owner deleted and restored in one tx').toBeGreaterThan(0)
    // Composite shapes several ops have to line up for: neither the ~1s smoke
    // sample nor a short deep slice reaches them reliably, so they are asserted
    // once a run reaches thousands of cases — the nightly's dedicated pass for
    // this suite does.
    if (stats.cases < 5000) return
    expect(stats.orderBlind, 'I order-blind carve-out reached').toBeGreaterThan(0)
    expect(stats.unseenMembersKept, 'I unseen-member carve-out reached').toBeGreaterThan(0)
    expect(stats.liveFieldRowsAtRevival, 'I saw a field row live at its owner\'s revival').toBeGreaterThan(0)
    expect(stats.restoredValuesChecked, `I checked a restored owner's present value — ${summary}`).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

/** o0's two equal tags: value rows 0 and 1, which a write of `['a']` folds. */
const twoAs: TxSpec = {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a', 'a']}]}

/** The tag row left once the fold of {@link twoAs} ran. */
const foldSurvivor = async (): Promise<{state: DbState; row: Row}> => {
  const state = await readState()
  const members = liveFieldRows(state, OWNERS[0]!, SCHEMAS.tags.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
  expect(members.map(row => row.content)).toEqual(['a'])
  return {state, row: members[0]!}
}

describe('oracle I: what a list write may keep', () => {
  // A survivor whose fold takes over a duplicate member that owns `tags: ['y']`.
  const loserOwnsY: LocalOp = {op: 'set', owner: {top: 0, nested: 1}, kind: 'tags', value: ['y']}
  const foldIntoSurvivor: LocalOp = {op: 'setMany', owner: {top: 0}, sets: [{kind: 'tags', value: ['a']}], unsets: []}
  const onSurvivor = (value: string[]): LocalOp => ({op: 'set', owner: {top: 0, nested: 0}, kind: 'tags', value})

  /** The fold ran (one `a` left), and the survivor's `tags`: cell and rows. */
  const survivorTags = async (): Promise<{cell: unknown; rows: string[]}> => {
    const {state, row: survivor} = await foldSurvivor()
    const rows = liveFieldRows(state, survivor.id, SCHEMAS.tags.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
    return {cell: bagOf(survivor)[SCHEMAS.tags.schema.name], rows: rows.map(row => row.content)}
  }

  it('a write that saw a moved-in member removes it', async () => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [loserOwnsY]}, {t: 'batch', ops: [
      foldIntoSurvivor, onSurvivor(['y']), onSurvivor([]),
    ]}]})
    expect(await survivorTags()).toEqual({cell: [], rows: []})
  })

  it('a write that names a moved-in member matches it', async () => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [loserOwnsY]}, {t: 'batch', ops: [
      foldIntoSurvivor, onSurvivor(['y']),
    ]}]})
    expect(await survivorTags()).toEqual({cell: ['y'], rows: ['y']})
  })

  it('a fold after the last write keeps what it moved in', async () => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [loserOwnsY]}, {t: 'batch', ops: [
      onSurvivor(['x']), foldIntoSurvivor,
    ]}]})
    const {cell, rows} = await survivorTags()
    expect(rows).toEqual(cell)
    expect([...cell as string[]].sort()).toEqual(['x', 'y'])
  })

  it('a fold after the last write keeps a member minted earlier in the tx', async () => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [
      loserOwnsY, onSurvivor(['x']), foldIntoSurvivor,
    ]}]})
    const {cell, rows} = await survivorTags()
    expect(rows).toEqual(cell)
    expect([...cell as string[]].sort()).toEqual(['x', 'y'])
  })

  it('a fold after the last write keeps a member a child edit added', async () => {
    const addUnderLoser: LocalOp = {op: 'addChild', parent: {within: 0, level: 'field', pick: 2}, content: {c: 'value', kind: 'tags', value: 'w'}, pos: 'last'}
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [loserOwnsY]}, {t: 'batch', ops: [
      onSurvivor(['x']), addUnderLoser, foldIntoSurvivor,
    ]}]})
    const {cell, rows} = await survivorTags()
    expect(rows).toEqual(cell)
    expect([...cell as string[]].sort()).toEqual(['w', 'x', 'y'])
  })

  it('a fold at commit keeps a member MATERIALIZE minted at commit', async () => {
    // A cell write beats a later same-tx child delete, so MATERIALIZE re-mints
    // the loser's `y` at commit; the status fold at commit then carries it in.
    await runCase({mode: 'local', txs: [
      {t: 'batch', ops: [{op: 'set', owner: {top: 1}, kind: 'status', value: 's'}]},
      {t: 'batch', ops: [
        {op: 'set', owner: {top: 1, nested: 0}, kind: 'tags', value: ['y']},
        {op: 'deleteRow', row: {within: 1, level: 'value', pick: 1}},
        {op: 'set', owner: {top: 0}, kind: 'status', value: 's'},
        {op: 'set', owner: {top: 0, nested: 0}, kind: 'tags', value: ['x']},
        {op: 'moveRow', row: {within: 1, level: 'field', pick: 0}, dest: {owner: {top: 0}, kind: 'count'}, pos: 'last'},
      ]},
    ]})
    const state = await readState()
    const [survivor, ...others] = liveFieldRows(state, OWNERS[0]!, SCHEMAS.status.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
    expect(others).toEqual([])
    const cell = bagOf(survivor)[SCHEMAS.tags.schema.name] as string[]
    const rows = liveFieldRows(state, survivor!.id, SCHEMAS.tags.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
    expect(rows.map(row => row.content)).toEqual(cell)
    expect([...cell].sort()).toEqual(['x', 'y'])
  })

  it('a member the write removed stays removed', async () => {
    await runCase({mode: 'local', txs: [
      {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a', 'b']}]},
      {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a']}]},
    ]})
    expect(bagOf((await readState()).byId.get(OWNERS[0]!))[SCHEMAS.tags.schema.name]).toEqual(['a'])
  })

  it('a member an earlier write in the tx removed stays removed', async () => {
    await runCase({mode: 'local', txs: [
      {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a', 'b']}]},
      {t: 'batch', ops: [
        {op: 'set', owner: {top: 0}, kind: 'tags', value: ['a']},
        {op: 'set', owner: {top: 0}, kind: 'tags', value: ['a', 'c']},
      ]},
    ]})
    expect(bagOf((await readState()).byId.get(OWNERS[0]!))[SCHEMAS.tags.schema.name]).toEqual(['a', 'c'])
  })

  it('a raw write removes a member the bag it replaced held', async () => {
    const tags = (value: string[]): LocalOp => ({op: 'rawBag', owner: {top: 0}, edits: [{kind: 'tags', value, remove: false}]})
    await runCase({mode: 'sync', txs: [
      {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a']}]},
      {t: 'raw', op: {op: 'rawDupField', top: 0, kind: 'tags', values: [{c: 'value', kind: 'tags', value: 'u'}], key: 'last', peerCell: false}},
      {t: 'batch', ops: [tags(['a', 'u']), tags(['a'])]},
    ]})
    const state = await readState()
    const members = liveFieldRows(state, OWNERS[0]!, SCHEMAS.tags.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
    expect(members.map(row => row.content)).toEqual(['a'])
    expect(bagOf(state.byId.get(OWNERS[0]!))[SCHEMAS.tags.schema.name]).toEqual(['a'])
  })
})

describe('a field row created in the tx is no value of the field row it sits under', () => {
  // o0's status field row gains a marked count row as its first child in the
  // same tx that writes status; DERIVE stamps that row's bit only at commit.
  const statusThen = (value: string, write: LocalOp): TxSpec[] => [
    {t: 'batch', ops: [{op: 'set', owner: {top: 0}, kind: 'status', value}]},
    {t: 'batch', ops: [
      {op: 'addChild', parent: {within: 0, level: 'field', pick: 0}, content: {c: 'marked', kind: 'count'}, pos: 'first'},
      write,
    ]},
  ]
  const statusRows = async () => {
    const state = await readState()
    const [fieldRow, ...others] = liveFieldRows(state, OWNERS[0]!, SCHEMAS.status.fieldId)
    expect(others).toEqual([])
    return {
      cell: bagOf(state.byId.get(OWNERS[0]!))[SCHEMAS.status.schema.name],
      values: valueRows(state, fieldRow!).map(row => row.content),
      nested: liveFieldRows(state, fieldRow!.id, SCHEMAS.count.fieldId).map(row => row.content),
    }
  }
  const countField = propertyFieldContent(SCHEMAS.count.fieldId)
  const writers = [
    {writer: 'eager', write: (value: string): LocalOp => ({op: 'set', owner: {top: 0}, kind: 'status', value})},
    {writer: 'raw', write: (value: string): LocalOp => ({op: 'rawBag', owner: {top: 0}, edits: [{kind: 'status', value, remove: false}]})},
  ]

  it.each(writers)('a $writer write of a new value rewrites the value row, not the field row', async ({write}) => {
    await runCase({mode: 'local', txs: statusThen('s', write('t'))})
    expect(await statusRows()).toEqual({cell: 't', values: ['t'], nested: [countField]})
  })

  // The field row's content decodes to the written value, so it would be
  // picked as the primary and the real value row folded away as its duplicate.
  it.each(writers)('a $writer write of the value the field row spells keeps the value row', async ({write}) => {
    await runCase({mode: 'local', txs: statusThen('s', write(countField))})
    const {values, ...rest} = await statusRows()
    expect(rest).toEqual({cell: countField, nested: [countField]})
    expect(values).toHaveLength(1)
  })
})

describe('a fold reads a row it carries over from its content, not a bit the tx has yet to stamp', () => {
  // The fold takes value row 1, with whatever it owns, into value row 0. Field
  // rows under o0 are listed tags, then value row 0's status and what it
  // carries, then value row 1's.
  const fold: LocalOp = {op: 'set', owner: {top: 0}, kind: 'tags', value: ['a']}
  const statusOn = (nested: number, value: string): LocalOp =>
    ({op: 'set', owner: {top: 0, nested}, kind: 'status', value})
  const markValueRow = (pick: number): LocalOp =>
    ({op: 'addChild', parent: {within: 0, level: 'value', pick}, content: {c: 'marked', kind: 'status'}, pos: 'last'})

  it.each([
    {holder: 'duplicate', stamped: 0, created: 1},
    {holder: 'survivor', stamped: 1, created: 0},
  ])('a field row the tx created on the $holder folds with the other one', async ({stamped, created}) => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [statusOn(stamped, 's')]}, {t: 'batch', ops: [
      markValueRow(created), fold,
    ]}]})
    const {state, row} = await foldSurvivor()
    const fieldRows = liveFieldRows(state, row.id, SCHEMAS.status.fieldId)
    expect(fieldRows).toHaveLength(1)
    expect(valueRows(state, fieldRows[0]!).map(value => value.content)).toEqual(['s'])
  })

  // The same one level down: both value rows own a status, and the status
  // field rows themselves carry a count row.
  it.each([
    {holder: 'duplicate', stamped: 1, created: 3},
    {holder: 'survivor', stamped: 2, created: 1},
  ])('a row the tx created on the field row of the $holder folds with the other one', async ({stamped, created}) => {
    const markFieldRow = (pick: number): LocalOp =>
      ({op: 'addChild', parent: {within: 0, level: 'field', pick}, content: {c: 'marked', kind: 'count'}, pos: 'last'})
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [statusOn(0, 's'), statusOn(1, 's')]},
      {t: 'batch', ops: [markFieldRow(stamped)]}, {t: 'batch', ops: [markFieldRow(created), fold]}]})
    const {state, row} = await foldSurvivor()
    const fieldRows = liveFieldRows(state, row.id, SCHEMAS.status.fieldId)
    expect(fieldRows).toHaveLength(1)
    expect(liveFieldRows(state, fieldRows[0]!.id, SCHEMAS.count.fieldId)).toHaveLength(1)
  })

  it('a field row rewritten to text in the tx keeps its text', async () => {
    await runCase({mode: 'local', txs: [twoAs, {t: 'batch', ops: [statusOn(0, 's'), statusOn(1, 's')]}, {t: 'batch', ops: [
      {op: 'editContent', row: {within: 0, level: 'field', pick: 2}, content: {c: 'text', text: 'note'}}, fold,
    ]}]})
    const {state, row} = await foldSurvivor()
    expect((state.liveChildren.get(row.id) ?? []).map(child => child.content))
      .toEqual([propertyFieldContent(SCHEMAS.status.fieldId), 'note'])
  })

  // An alias is resolved when the content naming it is written, and a stamped
  // row is not re-pointed when the alias later changes hands or is dropped.
  it.each([
    {alias: 'claimed by another property', claimant: SCHEMAS.count.fieldId as string | null},
    {alias: 'claimed by nothing', claimant: null},
  ])('a committed field row spelled by an alias now $alias keeps its property', async ({claimant}) => {
    await resetTestDb(sharedDb.db)
    const repo = await seedWorkspace()
    try {
      const run = (ops: LocalOp[]) => repo.tx(async tx => {
        for (const op of ops) {
          await applyLocalOp(tx, op, {events: new Map(), childTouched: new Set(), childPairs: new Set(), dupRisk: new Set(), deletedOwners: new Set()})
        }
      }, {scope: ChangeScope.BlockDefault})
      await run([{op: 'set', owner: {top: 0}, kind: 'tags', value: ['a', 'a']}])
      await run([statusOn(0, 's'), statusOn(1, 's2'), {op: 'set', owner: {top: 0, nested: 0}, kind: 'count', value: 1}])
      if (claimant !== null) {
        await repo.tx(tx => tx.create({
          id: claimant, workspaceId: WS, parentId: ROOT, orderKey: 'z0', content: 'Status', properties: {alias: ['Status']},
        }), {scope: ChangeScope.BlockDefault})
      }
      // Raw, as a stamp from before the alias moved: the bit and target stand.
      const before = await readState()
      const [, duplicate] = liveFieldRows(before, OWNERS[0]!, SCHEMAS.tags.fieldId).flatMap(fieldRow => valueRows(before, fieldRow))
      const [spelled] = liveFieldRows(before, duplicate!.id, SCHEMAS.status.fieldId)
      await sharedDb.db.writeTransaction(lock =>
        lock.execute(`UPDATE blocks SET content = '::[[Status]]' WHERE id = ?`, [spelled!.id]))
      await run([fold])
      const {state, row} = await foldSurvivor()
      const statusRows = liveFieldRows(state, row.id, SCHEMAS.status.fieldId)
      expect(statusRows).toHaveLength(1)
      expect(valueRows(state, statusRows[0]!).map(value => value.content)).toEqual(['s', 's2'])
      const counts = liveFieldRows(state, row.id, SCHEMAS.count.fieldId).flatMap(fieldRow => valueRows(state, fieldRow))
      expect(counts.map(value => value.content)).toEqual(['1'])
    } finally {
      await releaseTestRepos([repo])
    }
  })
})

it('a field row created in the tx folds with the one MATERIALIZE minted beside it', async () => {
  // Both sit under the duplicate a fold at commit takes away, so the survivor
  // must not end up with the pair.
  const status = (owner: OwnerSel): LocalOp => ({op: 'set', owner, kind: 'status', value: ''})
  await runCase({mode: 'local', txs: [{t: 'batch', ops: [
    status({top: 2}),
    {op: 'addChild', parent: {within: 2, level: 'value', pick: 0}, content: {c: 'marked', kind: 'status'}, pos: 'first'},
    status({top: 2, nested: 0}),
    {op: 'moveRow', row: {within: 2, level: 'field', pick: 1}, dest: {owner: {top: 2}, kind: 'tags'}, pos: 'first'},
  ]}]})
})
