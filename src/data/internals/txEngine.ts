/**
 * Tx engine — implements the public `Tx` interface (`src/data/api/tx.ts`)
 * over a PowerSync `writeTransaction` callback context. Spec §5.3, §10.
 *
 * Write-through to SQL: every primitive runs INSERT / UPDATE inline
 * against the writeTransaction's lock context. Triggers fire per
 * primitive (row_events written, upload routing decided). The engine
 * captures `(before, after)` per id in a tx-private snapshots map for
 * commit-walk handle diffing + undo recording. The shared cache is NOT
 * mutated mid-tx (v4.24) — outside-tx readers see only committed state.
 *
 * Reads:
 *   - by id (`tx.get`, and every primitive's own read of its row) —
 *     `TxImpl.lookup`: the rows this tx has read or written, else SQL.
 *   - `tx.childrenOf` — SQL the first time a parent is asked for, then the ids
 *     that listing gave, kept current by this tx's writes.
 *   - `tx.parentOf` and the other queries — SQL via the writeTransaction
 *     (read-your-own-writes natively).
 *   - `tx.peek` — sync; snapshots map first (own writes), then the
 *     pre-tx cache; never reads SQL.
 *
 * What lives here:  primitives, cycle check, single-workspace pin,
 * snapshots capture, codec at the four boundary sites.
 *
 * What lives in `commitPipeline.ts`:  the writeTransaction shell,
 * tx_context set/clear, command_events insert, post-commit cache walk,
 * undo recording, afterCommit dispatch.
 */

import type {
  AnyMutator,
  AnyPostCommitProcessor,
  AnyPropertyAssignment,
  AnyValuePresetCore,
  AnyPropertySchema,
  BlockData,
  BlockDataPatch,
  BlockReference,
  Mutator,
  NewBlockData,
  PropertyChildrenView,
  PropertySchema,
  ResolvedPropertySchema,
  SameTxEmittedEvent,
  SameTxEventPayload,
  SiblingAnchor,
  SiblingDirection,
  Tx,
  TxInsertOpts,
  TxMeta,
  TxSource,
  TxWriteOpts,
  User,
} from '@/data/api'
import { siblingPrecedes } from '@/data/orderKey'
import {
  BlockNotFoundError,
  ChangeScope,
  CycleError,
  DeletedConflictError,
  DeterministicIdCrossWorkspaceError,
  DuplicateIdError,
  MutatorNotRegisteredError,
  NotDeletedError,
  ParentDeletedError,
  ParentNotFoundError,
  ParentWorkspaceMismatchError,
  ProcessorNotRegisteredError,
  PropertySchemaScopeMismatchError,
  PropertySchemaIdentityError,
  SeededDefinitionWriteError,
  WorkspaceMismatchError,
  WorkspaceRegistryUnavailableError,
  WorkspaceNotPinnedError,
  normalizeReferences,
  scopePoliciesEquivalent,
} from '@/data/api'
import { isPropertySeedKey } from '@/data/propertySeeds'
import { propertyHideInOutlineProp } from '@/data/properties'
import { assertCanonicalBlockId, type BlockIdPolicy } from '@/data/blockId'
import { chunk as chunksOf, cloneDeep, pick } from 'lodash-es'
import { MAX_IDS_PER_IN_CLAUSE, buildInClause } from './sqlBinds'
import {
  BLOCKS_TABLE_COLUMN_NAMES,
  blockToRow,
  blockToRowParams,
  editTimeSql,
  parseBlockRow,
  type BlockRow,
} from '@/data/blockSchema'
import { recordWrite, type SnapshotsMap } from './txSnapshots'
import { IS_DESCENDANT_OF_SQL, propertyFieldRowsForParentsSql } from './treeQueries'
import {
  SELECT_BLOCK_BY_ALIAS_IN_WORKSPACE_SQL,
  SELECT_BLOCKS_BY_ALIAS_IN_WORKSPACE_SQL,
  readHasLiveReferrer,
  SELECT_LIVE_ROWS_LINKED_TO_SQL,
  readLiveRowsForIds,
} from './kernelQueries'
import { jsonValuesEqual } from './jsonCanonical'
import { deepFreeze, type BlockCache } from '@/data/blockCache'
import {
  getResolvedProperty,
  isResolvableFieldDefinition,
  requirePropertyWriteTarget,
  type PropertyWriteTarget,
  type PropertySchemaResolver,
} from './propertySchemaResolution'
import { readIsChildBackedWorkspace, readWorkspaceEncryptionMode } from '@/data/workspaceSchema'
import {
  BLOCK_AWAITS_SYNCED_VERSION_SQL,
  viewGapReadsOver,
  type ViewGapReads,
} from '@/data/internals/syncObserver/reconcile'
import { readLivePropertyDefinitionNames } from '@/data/internals/propertyKeyScan'
import {
  encodedPropertyValueToChildContents,
  isLeftOutOfChildrenView,
  propertyCellValueRejection,
  type IsPropertyFieldDefinition,
  type PropertyRowClassifier,
} from '@/data/propertyChildren'
import {
  changedPropertyNames,
  materializePropertyChildrenForExistingRow,
  reconcileFieldValueChildren,
  undecodableCellValueError,
  upsertFieldRow,
  type RevivalHistory,
} from './propertyChildrenProcessor'
import { deleteSubtreeAnnouncedInTx } from '@/data/subtreeDelete'
import { storedPropertyValue } from '@/data/rowProperty'
import { replaceNul } from '@/utils/string.js'
import { replayConflicts, replayTarget } from './replayMerge'

/** Minimal subset of `@powersync/common`'s `LockContext` we actually use.
 *  Production passes the real type; the test harness's
 *  `writeTransaction` callback exposes the same shape. */
export interface TxDb {
  execute(sql: string, params?: unknown[]): Promise<unknown>
  getAll<T>(sql: string, params?: unknown[]): Promise<T[]>
  getOptional<T>(sql: string, params?: unknown[]): Promise<T | null>
  get<T>(sql: string, params?: unknown[]): Promise<T>
}

/** The columns a write to an existing row may change. The rest identify the row
 *  and its origin. */
const MUTABLE_COLUMNS = {
  parentId: 'parent_id',
  referenceTargetId: 'reference_target_id',
  isFieldForm: 'is_field_form',
  orderKey: 'order_key',
  content: 'content',
  properties: 'properties_json',
  references: 'references_json',
  deleted: 'deleted',
  updatedAt: 'updated_at',
  userUpdatedAt: 'user_updated_at',
  updatedBy: 'updated_by',
} as const satisfies Partial<Record<keyof BlockData, keyof BlockRow>>
type MutableField = keyof typeof MUTABLE_COLUMNS
const MUTABLE_FIELDS = Object.keys(MUTABLE_COLUMNS) as MutableField[]

/** The part of `patch` that differs from `before`. */
const effectivePatch = (before: BlockData, patch: BlockDataPatch): BlockDataPatch => {
  const {referenceTargetId, isFieldForm, references, properties} = patch
  const content = patch.content === undefined ? undefined : replaceNul(patch.content)
  return {
    ...(content !== undefined && content !== before.content ? {content} : {}),
    ...(referenceTargetId !== undefined && referenceTargetId !== (before.referenceTargetId ?? null)
      ? {referenceTargetId}
      : {}),
    ...(isFieldForm !== undefined && isFieldForm !== (before.isFieldForm ?? false) ? {isFieldForm} : {}),
    // Canonicalized only to compare. What is written goes in as given: a
    // same-tx processor (`core.normalizeReferences`) canonicalizes it.
    ...(references !== undefined && !jsonValuesEqual(before.references, normalizeReferences(references))
      ? {references}
      : {}),
    ...(properties !== undefined && !jsonValuesEqual(before.properties, properties) ? {properties} : {}),
  }
}

/** A property's outline visibility is user-owned; all other seed metadata
 *  and type-definition metadata stay code-owned. Removing the override
 *  restores the declaration's default. */
const isEditableSeedPreference = (seedKey: string, row: BlockData, name: string): boolean =>
  isPropertySeedKey(seedKey)
  && name === propertyHideInOutlineProp.name
  && (row.properties[name] === undefined || typeof row.properties[name] === 'boolean')

/** A materialized seed definition's schema and lifecycle are code-owned.
 *  Only its outline preference is user-editable. This commit-time check
 *  also covers writes from the agent bridge, importer, and outline.
 *
 *  ONE commit-time check over the tx's snapshots map — the single
 *  convergence point for everything a tx wrote — rather than per-primitive
 *  guards. The per-site form needed every current and future write path to
 *  remember a call and missed three: `create` (forge a provenance-valid row
 *  at the publicly computable uuidv5 id before materialization runs),
 *  `restore` with a properties patch, and `update` that makes an occupant
 *  row BECOME provenance-valid (per-site guards checked only the `before`
 *  row). Checking (before, after) pairs here covers both directions for
 *  every primitive at once.
 *
 *  A seed row is one at a DECLARED seed's id (`declaredSeedKey`), whatever its
 *  bag says, or one whose own `seed:key` proves its id — which is all a seed
 *  this client does not declare (a disabled plugin's) has to go by.
 *
 *  Rules, under `BlockDefault` scope only:
 *   - a row may not BECOME a seed row (forgery);
 *   - a seed row's code-owned metadata may not change (which also covers
 *     stripping its provenance) and it may not be tombstoned or
 *     hard-deleted. Content/references edits and plain restores stay
 *     allowed — they don't touch the code-owned fields, and
 *     materialization itself restores tombstones.
 *
 *  The check is on the tx's NET effect: `snapshots` holds one (before,
 *  after) pair per row — first-touch `before` vs last-write `after` — so
 *  an intermediate state within the tx is never path-checked. A row
 *  forged mid-tx and reverted before commit converges to a net no-op and
 *  passes, even though its row/crud events may transit through the
 *  forged state on the way there. Accepted: same-tx processors observe
 *  net diffs too, the committed state is unforged either way, and sync
 *  is out of this guard's threat model regardless. */
export const assertNoSeedDefinitionWrites = (
  snapshots: SnapshotsMap,
  scope: ChangeScope,
  seedKeyOf: (row: BlockData) => string | undefined,
): void => {
  if (scope !== ChangeScope.BlockDefault) return
  for (const [id, {before, after}] of snapshots) {
    const seedKey = before === null ? undefined : seedKeyOf(before)
    if (before === null || seedKey === undefined) {
      if (after !== null && seedKeyOf(after) !== undefined) throw new SeededDefinitionWriteError(id)
      continue
    }
    if (
      after === null
      || changedPropertyNames(before.properties, after.properties)
        .some(name => !isEditableSeedPreference(seedKey, after, name))
      || (!before.deleted && after.deleted)
    ) {
      throw new SeededDefinitionWriteError(id)
    }
  }
}

/** Per-tx scheduling record produced by `tx.afterCommit`. The commit
 *  pipeline picks these up post-commit; rollback discards them. */
export interface AfterCommitJob {
  processorName: string
  /** Validated at enqueue (per spec §5.7) so the dispatcher doesn't have
   *  to re-parse. */
  args: unknown
  delayMs?: number
}

/** A single mutator call captured during the tx — pushed by `tx.run`
 *  (spec §4.4 / §13.3). Written into `command_events.mutator_calls`
 *  as JSON at commit time so audit and undo can see what each tx did
 *  in mutator-grain terms, not just the row-grain row_events log. */
export interface MutatorCallRecord {
  name: string
  args: unknown
}

/** Construction context for `TxImpl`. The pipeline assembles this and
 *  hands it off; primitives use the fields directly. */
export interface TxImplContext {
  txDb: TxDb
  snapshots: SnapshotsMap
  cache: BlockCache
  meta: TxMeta
  afterCommitJobs: AfterCommitJob[]
  /** Mutable list of mutator calls captured during the tx. Pushed by
   *  `tx.run`; the pipeline pre-populates with the outermost call from
   *  `repo.mutate.X` / `repo.run`. JSON-serialized into
   *  `command_events.mutator_calls` at commit time. */
  mutatorCalls: MutatorCallRecord[]
  /** Mutable list of same-tx domain events emitted by tx primitives /
   *  mutators. Same-tx event processors consume this list before commit. */
  sameTxEvents: SameTxEmittedEvent[]
  /** Now provider — injected for testability (deterministic timestamps). */
  now: () => number
  /** Mutator registry snapshot (taken at tx start). */
  mutators: ReadonlyMap<string, AnyMutator>
  /** Processor registry snapshot (taken at tx start). Used by
   *  `tx.afterCommit` to validate `scheduledArgs` against the
   *  processor's `scheduledArgsSchema` at enqueue time so a bad arg
   *  fails the originating tx (clean rollback) instead of failing
   *  later at fire time. */
  processors: ReadonlyMap<string, AnyPostCommitProcessor>
  /** Tx-start-captured resolver factory — mirrors the commit pipeline's own
   *  `resolverFor` closure (built from the same registry-factory /
   *  workspaceId / seed-name-counts triple) so both surfaces resolve
   *  property schemas against one registry snapshot per tx, without this
   *  context re-deriving that closure itself. */
  propertySchemaResolverFor: (workspaceId: string) => PropertySchemaResolver
  /** The definition ids the workspace's `'non-hidden'` view skips (`outlineSkippedFieldIds` over the
   *  same tx-start registry snapshot the resolver reads), for the
   *  `'non-hidden'` child view. */
  outlineSkippedFieldIdsFor: (workspaceId: string) => ReadonlySet<string>
  /** Tx-start write scope; null permits stage-0 or explicitly forced writes.
   *  A scope with workspaceId null has no open workspace and refuses writes. */
  writableWorkspace: {readonly workspaceId: string | null} | null
  /** Settled processors write projections, not new cell-side intent. */
  propertyWritesAreSettled: () => boolean
  /** The write history the revival processor reads; see `revivedInThisTx`. */
  revivalHistory: RevivalHistory
  valuePresets?: ReadonlyMap<string, AnyValuePresetCore>
  /** Content → the `references` it already implies, snapshotted at tx start
   *  from `contentReferencePrefillsFacet` — see `Tx.derivedReferencesFor`.
   *  Absent means no contributor, so nothing is prefilled and every row is
   *  left to whatever parses content in that configuration. */
  contentReferencePrefill?: (content: string) => BlockReference[] | undefined
  /** UUID generator — injected for testability. */
  newId: () => string
  /** Block-id shape contract for this tx's inserts (issue #456) — see
   *  `@/data/blockId`. REQUIRED, with no default here or in `RunTxParams`,
   *  even though `RepoOptions.blockIdPolicy` has one: a default on the
   *  plumbing would mean a context that simply forgot to pass the policy
   *  silently gets a policy, which is the failure mode this whole change
   *  exists to remove. `Repo` is the one place that decides. */
  blockIdPolicy: BlockIdPolicy
  /** Write observation hook for the commit pipeline's derivation re-run
   *  pass (issue #402): called once per recorded row write, from the same
   *  choke point as `recordWrite`, with THIS write's (before, after) pair
   *  — per-write granularity, unlike the snapshots map's net (tx-start,
   *  latest) pair. The pipeline uses it to maintain per-row write
   *  generations and the per-field settled-write baseline (which needs to
   *  know exactly which fields each individual write touched, so a
   *  settled amendment and a later unsettled write to the SAME row stay
   *  distinguishable). Absent in contexts that don't run the same-tx pass
   *  (tests constructing TxImpl directly). */
  onWrite?: (id: string, before: BlockData | null, after: BlockData | null) => void
}

// Live `blocks`-table column list: storage columns + local-only derived
// columns (`reference_target_id`). Everything this engine touches is the
// live table, never `blocks_synced`.
const COLUMN_NAMES = BLOCKS_TABLE_COLUMN_NAMES
const COLUMN_LIST = COLUMN_NAMES.join(', ')
const COLUMN_PLACEHOLDERS = buildInClause(COLUMN_NAMES.length)

const SELECT_BY_ID_SQL = `SELECT ${COLUMN_LIST} FROM blocks WHERE id = ?`
const SELECT_CHILDREN_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks WHERE parent_id = ? AND deleted = 0 ORDER BY order_key, id`
// §9 binding selection discipline: field-row selection keys on the BIT as
// well as the target — without it an unmarked `((fieldId))` link row could
// be SELECTED as the field row and its first child overwritten with the
// encoded value.
const SELECT_PROPERTY_FIELD_CHILD_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks
   WHERE workspace_id = ?
     AND parent_id = ?
     AND reference_target_id = ?
     AND is_field_form = 1
     AND deleted = 0
   ORDER BY order_key, id`
/** Existence probes for `tx.hasChildren`. The live-only form keeps the
 *  `deleted = 0` clause so it stays served by the partial
 *  `idx_blocks_parent_order`; the `includeDeleted` form drops it (and so
 *  cannot use that partial index — table scan), used only off hot paths
 *  to detect a row that ever had children vs a never-populated stub. */
const SELECT_HAS_CHILD_SQL =
  `SELECT 1 AS one FROM blocks WHERE parent_id = ? AND deleted = 0 LIMIT 1`
const SELECT_HAS_CHILD_INCLUDING_DELETED_SQL =
  `SELECT 1 AS one FROM blocks WHERE parent_id = ? LIMIT 1`
/** Root-level siblings (parent_id IS NULL). When a tx has pinned a
 *  workspace, scope to that workspace so `tx.childrenOf(null)` doesn't
 *  spill across workspaces — important for single-workspace-per-tx
 *  invariants and for sibling-position helpers like createSiblingAbove
 *  on root blocks. */
const SELECT_ROOT_SIBLINGS_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks WHERE parent_id IS NULL AND deleted = 0 AND workspace_id = ? ORDER BY order_key, id`
const SELECT_NEXT_CHILD_SIBLING_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks
   WHERE parent_id = ? AND deleted = 0
     AND (order_key > ? OR (order_key = ? AND id > ?))
   ORDER BY order_key, id
   LIMIT 1`
const SELECT_PREVIOUS_CHILD_SIBLING_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks
   WHERE parent_id = ? AND deleted = 0
     AND (order_key < ? OR (order_key = ? AND id < ?))
   ORDER BY order_key DESC, id DESC
   LIMIT 1`
const SELECT_NEXT_ROOT_SIBLING_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks
   WHERE parent_id IS NULL AND deleted = 0 AND workspace_id = ?
     AND (order_key > ? OR (order_key = ? AND id > ?))
   ORDER BY order_key, id
   LIMIT 1`
const SELECT_PREVIOUS_ROOT_SIBLING_SQL =
  `SELECT ${COLUMN_LIST} FROM blocks
   WHERE parent_id IS NULL AND deleted = 0 AND workspace_id = ?
     AND (order_key < ? OR (order_key = ? AND id < ?))
   ORDER BY order_key DESC, id DESC
   LIMIT 1`
const SELECT_PARENT_SQL =
  `SELECT p.* FROM blocks AS c JOIN blocks AS p ON p.id = c.parent_id WHERE c.id = ? AND p.deleted = 0`
const INSERT_SQL = `INSERT INTO blocks (${COLUMN_LIST}) VALUES (${COLUMN_PLACEHOLDERS})`

/** Rows per multi-row INSERT in {@link TxImpl.createMany}.
 *
 *  `sqlBinds` does not govern this one: it states the ceiling for `IN (…)`
 *  READS over a caller-sized id list, and this is an INSERT. Derived from the
 *  column count so it stays correct when a column is added, and sized against
 *  SQLITE_MAX_VARIABLE_NUMBER (32766 on the shipped build) with room to spare.
 *
 *  EXPORTED because it is a boundary nothing would otherwise cross: the only
 *  caller batches on a row budget below it, so a test that does not derive its
 *  fixture from this number never runs the multi-chunk path at all — and that
 *  path is where the per-chunk `record` and the deferred `pinWorkspace` below
 *  have any effect. */
export const BULK_INSERT_ROWS_PER_STATEMENT =
  Math.floor(3000 / BLOCKS_TABLE_COLUMN_NAMES.length)

type PropertyBagWrites = ReadonlyMap<string, ResolvedPropertySchema<unknown>> | null

const bulkInsertSql = (rowCount: number): string =>
  `INSERT INTO blocks (${COLUMN_LIST}) VALUES `
  + new Array(rowCount).fill(`(${COLUMN_PLACEHOLDERS})`).join(', ')

const derivedWrite = Symbol('derived property write')
type EngineWriteOpts = TxWriteOpts & {[derivedWrite]?: true}
type EngineInsertOpts = TxInsertOpts & EngineWriteOpts

/** One row of a replay: `target` is what it is driven to, and `from`, the entry's other
 *  side, which tells what the entry changed. */
export interface ReplayRow {
  readonly id: string
  readonly target: BlockData | null
  readonly from: BlockData | null
}

export class TxImpl implements Tx {
  readonly meta: TxMeta
  get readDb(): Tx['readDb'] { return this.ctx.txDb }
  private readonly userWrittenIds = new Set<string>()
  private readonly explicitlyUnsetProperties = new Map<string, Set<string>>()
  private userWritesFinished = false
  private readonly propertyChildTx: Tx

  finishUserWrites(): void {
    this.userWritesFinished = true
  }

  hasUserWrite(id: string): boolean {
    return this.userWrittenIds.has(id)
  }

  wasPropertyUnset(id: string, name: string): boolean {
    return this.explicitlyUnsetProperties.get(id)?.has(name) ?? false
  }

  private recordPropertyUnsets(id: string, names: Iterable<string>): void {
    for (const name of names) {
      let unsets = this.explicitlyUnsetProperties.get(id)
      if (!unsets) this.explicitlyUnsetProperties.set(id, unsets = new Set())
      unsets.add(name)
    }
  }

  private readonly ctx: TxImplContext

  /** True once `meta.workspaceId` has been pinned by the first write
   *  (or first write candidate that the engine validated to insert). */
  private workspacePinned = false

  /** Ids inserted in THIS tx by a `{systemMint: true}` insert.
   *  Same-tx follow-up writes (`update` / `setProperty` / `move` / …) to one
   *  of these HOLD `updated_at` at the `0` pristine sentinel instead of
   *  advancing it — mirrors the upload compactor's same-tx CREATE+PATCH fusion
   *  (`createTxId`), so the multi-write shaping a deterministic-id mint does
   *  (content + alias prop + type marker) uploads as a single pristine default
   *  the reconcile gate lets yield. Per-tx (the engine builds a fresh TxImpl
   *  per `repo.tx`), so it never leaks across transactions. */
  private readonly systemMintedIds = new Set<string>()

  /** Per-tx cache of the properties-as-blocks flip predicate (docs/properties-as-blocks-migration.html §6):
   *  workspaceId → `properties_migration` at or past 'children'. One
   *  `workspaces` read per workspace per tx; the column is synced-only
   *  (never written through this engine), so within-tx staleness cannot
   *  occur. */
  private readonly childBackedWorkspaceCache = new Map<string, boolean>()
  /** Per-tx cache of `workspaces.encryption_mode`, which is written only
   *  outside any tx (sync, `markLocalWorkspaceConverted`) and so waits behind
   *  this tx's write lock. */
  private readonly encryptionModeCache = new Map<string, Promise<string | null>>()

  /** Every `blocks` row this tx has read or written, as it is stored now;
   *  `null` for an id with no row. Kept as the stored text: no object a caller
   *  holds, whether passed in or handed out, can change what {@link lookup}
   *  answers. */
  private readonly rows = new Map<string, BlockRow | null>()

  /** The ids of the live children of every parent this tx has listed. Writing a
   *  block's properties lists the same few parents again and again. Each id's
   *  row is in {@link rows}. */
  private readonly listedChildren = new Map<string, Set<string>>()
  /** Rows written so far. */
  private writes = 0

  constructor(ctx: TxImplContext) {
    this.ctx = ctx
    this.meta = ctx.meta
    const derivedOps: Pick<Tx, 'create' | 'createMany' | 'createOrGet' | 'update' | 'restore' | 'delete' | 'move' | 'setProperty' | 'unsetProperty' | 'setProperties'> = {
      create: (data, opts) => this.create(data, {...opts, [derivedWrite]: true}),
      createMany: (data, opts) => this.createMany(data, {...opts, [derivedWrite]: true}),
      createOrGet: (data, opts) => this.createOrGet(data, {...opts, [derivedWrite]: true}),
      update: (id, patch, opts) => this.update(id, patch, {...opts, [derivedWrite]: true}),
      restore: (id, patch, opts) => this.restore(id, patch, {...opts, [derivedWrite]: true}),
      delete: id => this.delete(id, {[derivedWrite]: true}),
      move: (id, target, opts) => this.move(id, target, {...opts, [derivedWrite]: true}),
      setProperty: (id, schema, value, opts) => this.setProperty(id, schema, value, {...opts, [derivedWrite]: true}),
      unsetProperty: (id, schema, opts) => this.unsetProperty(id, schema, {...opts, [derivedWrite]: true}),
      setProperties: (id, changes, opts) => this.setProperties(id, changes, {...opts, [derivedWrite]: true}),
    }
    this.propertyChildTx = new Proxy(this, {
      get: (target, key) => {
        if (Object.hasOwn(derivedOps, key)) return Reflect.get(derivedOps, key)
        const value = Reflect.get(target, key, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    if (ctx.meta.workspaceId !== null) {
      this.workspacePinned = true
    }
  }

  private propertySchemaResolverFor(workspaceId: string): PropertySchemaResolver {
    return this.ctx.propertySchemaResolverFor(workspaceId)
  }

  private async propertyWriteTarget<T>(
    row: BlockData,
    schema: PropertySchema<T>,
  ): Promise<PropertyWriteTarget<T>> {
    return requirePropertyWriteTarget(
      schema,
      this.propertySchemaResolverFor(row.workspaceId),
      await this.isPropertyChildBackedWorkspace(row.workspaceId) ? 'children' : 'cell',
    )
  }

  /** Only changed keys are new intent: an unchanged orphan must survive edits. */
  private async preparePropertyBagWrite(
    before: BlockData | null,
    after: BlockData,
  ): Promise<PropertyBagWrites> {
    const previous = before?.properties ?? {}
    const names = changedPropertyNames(previous, after.properties)
    if (names.length === 0) {
      after.properties = previous
      return null
    }
    // Capture changed inputs before the first await. The next write uses this bag as its preimage.
    after.properties = cloneDeep(after.properties)
    if (this.ctx.propertyWritesAreSettled()) return null
    const resolver = this.propertySchemaResolverFor(after.workspaceId)
    const childSchemas = await this.isPropertyChildBackedWorkspace(after.workspaceId)
      ? new Map<string, ResolvedPropertySchema<unknown>>()
      : null
    for (const name of names) {
      const resolution = resolver.resolve(name)
      const encoded = storedPropertyValue(after.properties, name)
      if (resolution.status !== 'resolved') {
        // A cell can carry an unregistered key. A known definition with no
        // local codec may own backlinks this writer cannot maintain.
        if (childSchemas === null && resolution.reason !== 'behavior-unavailable') continue
        // Orphan cleanup cannot leave children owned by an existing definition.
        if (resolution.reason === 'definition-unavailable' && encoded === undefined) continue
        throw new PropertySchemaIdentityError(name, resolution.reason)
      }
      if (childSchemas === null) continue
      const schema = resolution.schema
      if (encoded !== undefined) {
        const rejection = propertyCellValueRejection(schema, encoded)
        if (rejection) throw undecodableCellValueError(name, after.id, schema, rejection)
      }
      childSchemas.set(name, schema)
    }
    return childSchemas
  }

  /** A row this tx brought back from a tombstone. Its eager child writes take
   *  the revival's history, so they reuse the tombstoned field and value rows
   *  instead of minting replacements the deferred revival would then defer to.
   *  Written now, not left to that pass: the row may die again before it runs.
   *  A row still deleted takes the plain write, which refuses a live child. */
  private revivedInThisTx(row: BlockData): boolean {
    return !row.deleted && this.ctx.revivalHistory.tombstonedDuringTx(row.id)
  }

  /** `previous` is the bag the write replaced: `{}` for a create. */
  private async writePropertyBagChildren(
    row: BlockData,
    schemas: PropertyBagWrites,
    previous: BlockData['properties'],
  ): Promise<void> {
    if (schemas === null || schemas.size === 0) return
    await materializePropertyChildrenForExistingRow(
      this.propertyChildTx, row, {resolveNameSchema: name => schemas.get(name)}, [...schemas.keys()],
      {previous, revive: this.revivedInThisTx(row) ? this.ctx.revivalHistory : undefined},
    )
  }

  /** Scope-consistency guard shared by every property write primitive
   *  (`setProperty` / `unsetProperty` / `setProperties`). The tx was admitted
   *  under `this.meta.scope`, chosen from the CALLER's `schema.changeScope`. If
   *  the definition's change-scope was edited after the caller captured its
   *  schema, the resolved scope can differ — admitting the write under the
   *  stale scope would bypass the read-only gate and misroute its undo entry.
   *  Compare by POLICY (read-only behavior + undoability), not identity: a
   *  same-policy difference (e.g. the references processor writing a
   *  BlockDefault property under its own `References` bucket) is intentional
   *  and harmless, while a policy difference (a stale UiState schema writing a
   *  now-BlockDefault property) is exactly the bypass/misroute this guards. */
  private assertPropertyWriteScope(resolvedSchema: PropertySchema<unknown>): void {
    if (!scopePoliciesEquivalent(resolvedSchema.changeScope, this.meta.scope)) {
      throw new PropertySchemaScopeMismatchError(
        resolvedSchema.name, this.meta.scope, resolvedSchema.changeScope,
      )
    }
  }

  resolvePropertyFieldSchema(
    workspaceId: string,
    fieldId: string,
  ): AnyPropertySchema | null {
    const resolution = this.propertySchemaResolverFor(workspaceId).resolveField(fieldId)
    return resolution.status === 'resolved' ? resolution.schema : null
  }

  async isPropertyChildBackedWorkspace(workspaceId: string): Promise<boolean> {
    const cached = this.childBackedWorkspaceCache.get(workspaceId)
    if (cached !== undefined) return cached
    const flipped = await readIsChildBackedWorkspace(this.ctx.txDb, workspaceId)
    this.childBackedWorkspaceCache.set(workspaceId, flipped)
    return flipped
  }

  workspaceEncryptionMode(workspaceId: string): Promise<string | null> {
    let mode = this.encryptionModeCache.get(workspaceId)
    if (mode === undefined) {
      mode = readWorkspaceEncryptionMode(this.ctx.txDb, workspaceId)
      this.encryptionModeCache.set(workspaceId, mode)
    }
    return mode
  }

  /** REFUSED once this transaction has written, and that is the whole reason
   *  it is a method rather than a handle. `STAGED_VIEW_GAP_SQL` joins `blocks`
   *  and fires on `b.updated_at <> s.updated_at`, so on the transaction's own
   *  connection this transaction's uncommitted edits are part of the answer —
   *  a row it just touched reads as still draining. The read through the
   *  Repo's handle that this replaced saw committed state and could not do
   *  that, so the hazard is new and structural rather than a caller's mistake.
   *
   *  Asked BEFORE the first write the answer is about committed state, which
   *  is what a precondition means. Asked after, a caller that re-arms on the
   *  `transient: true` refusal re-arms on its own writes, forever. */
  private viewGapReadsBeforeAnyWrite(asked: string): ViewGapReads {
    if (this.ctx.snapshots.size > 0) {
      throw new Error(
        `tx.${asked}: asked after this transaction has written. It reads this ` +
        "transaction's own uncommitted rows, so the answer would describe this " +
        'transaction rather than the sync drain. Ask it before the first write.',
      )
    }
    return viewGapReadsOver(this.ctx.txDb)
  }

  stagedSyncViewGap(): Promise<string | null> {
    return this.viewGapReadsBeforeAnyWrite('stagedSyncViewGap').stagedSyncViewGap()
  }

  workspaceUnappliedCount(workspaceId: string): Promise<number> {
    return this.viewGapReadsBeforeAnyWrite('workspaceUnappliedCount')
      .workspaceUnappliedCount(workspaceId)
  }

  async awaitsSyncedVersion(id: string): Promise<boolean> {
    return await this.ctx.txDb.getOptional(BLOCK_AWAITS_SYNCED_VERSION_SQL, [id]) !== null
  }

  createdInThisTx(id: string): boolean {
    const entry = this.ctx.snapshots.get(id)
    return entry !== undefined && entry.before === null
  }

  contentChangedInThisTx(id: string): boolean {
    const entry = this.ctx.snapshots.get(id)
    return entry !== undefined && entry.before?.content !== entry.after?.content
  }

  async liveRowsForIds(workspaceId: string, ids: readonly string[]): Promise<BlockData[]> {
    return readLiveRowsForIds(this.ctx.txDb, workspaceId, ids)
  }

  async propertyFieldRowsForParents(
    workspaceId: string,
    parentIds: readonly string[],
  ): Promise<BlockData[]> {
    if (parentIds.length === 0) return []
    const out: BlockData[] = []
    for (const chunk of chunksOf(parentIds, MAX_IDS_PER_IN_CLAUSE)) {
      const rows = await this.ctx.txDb.getAll<BlockRow>(
        propertyFieldRowsForParentsSql(COLUMN_LIST, chunk.length),
        [workspaceId, ...chunk],
      )
      out.push(...rows.map(this.hydrate))
    }
    return out
  }

  async tombstonedPropertyFieldRows(
    workspaceId: string,
    parentId: string,
  ): Promise<BlockData[]> {
    // Delegated, so the index hint and the reason for it have ONE home. This
    // reads that owner's live field rows too — a handful of rows — which is
    // cheaper than a second statement of the same query.
    const rows = await this.propertyFieldRowsForParents(workspaceId, [parentId])
    return rows.filter(row => row.deleted)
  }

  async deletedChildrenOf(parentId: string): Promise<BlockData[]> {
    const rows = await this.ctx.txDb.getAll<BlockRow>(
      `SELECT ${COLUMN_LIST} FROM blocks WHERE parent_id = ? AND deleted = 1
        ORDER BY order_key, id`,
      [parentId],
    )
    return rows.map(this.hydrate)
  }

  async livePropertyDefinitionNames(
    workspaceId: string,
    names: readonly string[],
  ): Promise<Map<string, string[]>> {
    return readLivePropertyDefinitionNames(this.ctx.txDb, workspaceId, names)
  }

  /** §9 recognition, fieldId half, bound to this workspace's LIVE resolver. */
  private isFieldDefinitionCheckerFor(workspaceId: string): IsPropertyFieldDefinition {
    const resolver = this.propertySchemaResolverFor(workspaceId)
    return (fieldId) => isResolvableFieldDefinition(resolver.resolveField(fieldId))
  }

  /** See the `Tx.isPropertyFieldDefinition` contract — the same checker
   *  `isFieldDefinitionCheckerFor` builds, exposed per call. */
  isPropertyFieldDefinition(workspaceId: string, fieldId: string): boolean {
    return this.isFieldDefinitionCheckerFor(workspaceId)(fieldId)
  }

  /** Record one row write's (before, after) into the tx snapshots.
   *
   *  INVARIANT: every write to `blocks` inside a repo transaction is recorded
   *  here, once its statement has succeeded. {@link lookup} answers from
   *  {@link rows} without asking the database, and callers write back what it
   *  answered, so a write that skips this — raw SQL on the tx connection, a
   *  trigger that writes `blocks` — would be lost to the row's older state.
   *  {@link childrenOf} rests on it the same way. */
  private record(id: string, before: BlockData | null, after: BlockData | null): void {
    recordWrite(this.ctx.snapshots, id, before, after)
    this.rows.set(id, after === null ? null : blockToRow(after))
    this.writes += 1
    if (before?.parentId) this.listedChildren.get(before.parentId)?.delete(id)
    if (after?.parentId && !after.deleted) this.listedChildren.get(after.parentId)?.add(id)
    this.ctx.onWrite?.(id, before, after)
  }

  /** Change the stored row from `before`, as the caller read it, to `after`,
   *  and answer the row as it is stored now. The one UPDATE of `blocks` here.
   *
   *  It names the columns that differ, and beyond them only what the body
   *  states: the side indexes' triggers fire on the columns a statement NAMES,
   *  equal values included.
   *
   *  What is recorded is those columns over the row as stored just before the
   *  statement, not `after` whole: when two writes overlap (`Promise.all`),
   *  `after` holds the row from before the other one. */
  private async updateRow(before: BlockData, after: BlockData): Promise<BlockData> {
    const {id} = before
    const from = blockToRow(before)
    const to = blockToRow(after)
    const changed = MUTABLE_FIELDS.filter(field => from[MUTABLE_COLUMNS[field]] !== to[MUTABLE_COLUMNS[field]])
    if (changed.length === 0) return before
    const columns = changed.map(field => MUTABLE_COLUMNS[field])
    const sets = columns.map(column => `${column} = ?`)
    // A row stored without an edit time reads it from the `updated_at` this
    // statement moves (`parseBlockRow`).
    if (changed.includes('updatedAt') && !changed.includes('userUpdatedAt')) {
      sets.push(`user_updated_at = ${editTimeSql()}`)
    }
    // The search trigger fires on `content` and reads from these two columns
    // whether a field row belongs in the index.
    const movesInSearch = (before.isFieldForm || after.isFieldForm)
      && (changed.includes('isFieldForm') || changed.includes('referenceTargetId'))
    if (movesInSearch && !changed.includes('content')) sets.push('content = content')
    await this.ctx.txDb.execute(
      `UPDATE blocks SET ${sets.join(', ')} WHERE id = ?`,
      [...columns.map(column => to[column]), id],
    )
    this.pinWorkspace(before.workspaceId)
    const newest = parseBlockRow(this.rows.get(id)!)
    const stored = {...newest, ...pick(after, changed)}
    this.record(id, newest, stored)
    return stored
  }

  // ──── Reads ────

  /** Keep a complete row read on this tx's connection for {@link lookup}. A row
   *  this tx has written is left alone: the read may be from before the write. */
  private remember(id: string, row: BlockRow | null): void {
    if (!this.ctx.snapshots.has(id)) this.rows.set(id, row)
  }

  private readonly hydrate = (row: BlockRow): BlockData => {
    this.remember(row.id, row)
    return parseBlockRow(row)
  }

  /** The row at `id` as a SELECT on this tx's connection would return it, for
   *  every by-id read here. Rests on the invariant at {@link record}. The
   *  answer is the caller's own to change. */
  private async lookup(id: string): Promise<BlockData | null> {
    let row = this.rows.get(id)
    if (row === undefined) {
      row = await this.ctx.txDb.getOptional<BlockRow>(SELECT_BY_ID_SQL, [id])
      this.remember(id, row)
    }
    return row === null ? null : parseBlockRow(row)
  }

  async get(id: string): Promise<BlockData | null> {
    return this.lookup(id)
  }

  peek(id: string): BlockData | null {
    const entry = this.ctx.snapshots.get(id)
    if (!entry) return this.ctx.cache.getSnapshot(id) ?? null
    // Publish one immutable snapshot per version without freezing caller-owned values.
    if (entry.after && !Object.isFrozen(entry.after)) entry.after = deepFreeze(cloneDeep(entry.after))
    return entry.after
  }

  // ──── Lifecycle ────

  async create(data: NewBlockData, opts?: EngineInsertOpts): Promise<string> {
    this.checkWorkspace(data.workspaceId)
    await this.requireParentInWorkspace(data.parentId, data.workspaceId)
    this.assertWritableWorkspace(data.workspaceId)
    const id = data.id ?? this.ctx.newId()
    const row = this.buildNewBlockRow(id, data, opts, 'tx.create')
    const propertyWrites = await this.preparePropertyBagWrite(null, row)
    try {
      await this.ctx.txDb.execute(INSERT_SQL, blockToRowParams(row))
    } catch (e) {
      if (isUniqueConstraint(e, 'blocks.id')) throw new DuplicateIdError(id)
      throw e
    }
    this.markSystemMint(id, opts)
    this.pinWorkspace(data.workspaceId)
    this.record(id, null, row)
    await this.writePropertyBagChildren(row, propertyWrites, {})
    return id
  }

  /**
   * Create many rows with one batched parent check and one INSERT per chunk,
   * where {@link create} pays a SELECT and an INSERT per row.
   *
   * Every guarantee `create` makes is kept — each row is workspace-checked,
   * each parent is proven to exist in the same workspace, each id goes through
   * the same shape policy, and each row is `record`ed so the same-tx
   * processors and the snapshot cache see it exactly as they would one at a
   * time. What goes away is the REPETITION: a parent named by two hundred rows
   * is read once, and two hundred inserts become one statement. `create`
   * remains the door for a single row; this one is for a caller that already
   * knows its whole write set.
   *
   * ORDER IS PART OF THE CONTRACT: a row may name a parent created earlier in
   * the SAME call — a value child under the field row above it — so parents
   * are resolved against the ids built here before the database is asked.
   * Rows are inserted in the order given, so a forward reference is a
   * `ParentNotFoundError` rather than a row whose parent lands after it.
   */
  async createMany(rows: readonly NewBlockData[], opts?: EngineInsertOpts): Promise<string[]> {
    if (rows.length === 0) return []
    const built: {
      id: string; row: BlockData; checkParent: boolean
      propertyWrites: PropertyBagWrites
    }[] = []
    const mintedBefore = new Set<string>()
    const parentsToCheck = new Set<string>()
    // The workspace this batch writes to, established by its first row and held
    // LOCALLY — not by pinning the transaction. Pinning here would pin it on the
    // way to a refusal: a batch that throws on a missing parent or a bad id
    // writes nothing, and a transaction left pinned by a zero-write call then
    // rejects a later valid write to another workspace and lets `afterCommit`
    // through for a transaction that never wrote. `create` pins after its
    // insert; this pins after the batch's.
    //
    // The comparison itself is DEFENCE IN DEPTH, labelled as such: dropping it
    // fails no test, because `core.deriveReferenceTarget` runs over the second
    // row and its `stampReferenceTarget` takes the same check. That guard is
    // incidental — it holds only while some processor happens to touch the row
    // — and it pays for every insert and its triggers first.
    let batchWorkspaceId: string | null = null
    for (const data of rows) {
      this.checkWorkspace(data.workspaceId)
      if (batchWorkspaceId === null) batchWorkspaceId = data.workspaceId
      else if (batchWorkspaceId !== data.workspaceId) {
        throw new WorkspaceMismatchError(batchWorkspaceId, data.workspaceId)
      }
      this.assertWritableWorkspace(data.workspaceId)
      const id = data.id ?? this.ctx.newId()
      // Decided HERE, against the ids minted BEFORE this row, and carried on
      // the entry. Re-deriving it after the loop would ask a completed set,
      // which answers yes for a parent that comes LATER — the row would skip
      // this check and fail on the storage trigger instead, with a message
      // that names neither the row nor its parent.
      const checkParent = data.parentId !== null && !mintedBefore.has(data.parentId)
      if (checkParent) parentsToCheck.add(data.parentId!)
      // A collision WITHIN the batch, which the `blocks` lookup below cannot
      // see: two rows carrying one explicit id, or a `newId` that repeated.
      // Left to the INSERT it would surface as a raw constraint error rather
      // than `DuplicateIdError`, and from a later chunk, after earlier chunks
      // had already been written.
      if (mintedBefore.has(id)) throw new DuplicateIdError(id)
      mintedBefore.add(id)
      const row = this.buildNewBlockRow(id, data, opts, 'tx.createMany')
      const propertyWrites = await this.preparePropertyBagWrite(null, row)
      built.push({id, row, checkParent, propertyWrites})
    }

    // One lookup for every distinct parent not minted in this call. The same
    // two refusals `requireParentInWorkspace` raises, raised on the same rows.
    const seen = new Map<string, {workspace_id: string}>()
    for (const chunk of chunksOf([...parentsToCheck], MAX_IDS_PER_IN_CLAUSE)) {
      const found = await this.ctx.txDb.getAll<{id: string; workspace_id: string}>(
        `SELECT id, workspace_id FROM blocks WHERE id IN (${buildInClause(chunk.length)})`,
        chunk,
      )
      for (const row of found) seen.set(row.id, row)
    }
    for (const {row, checkParent} of built) {
      if (!checkParent || row.parentId === null) continue
      const parent = seen.get(row.parentId)
      if (parent === undefined) throw new ParentNotFoundError(row.parentId)
      if (parent.workspace_id !== row.workspaceId) {
        throw new ParentWorkspaceMismatchError(
          row.parentId, parent.workspace_id, row.workspaceId,
        )
      }
    }

    // Duplicates are found by READING, before anything is written. The
    // alternative — let the multi-row INSERT fail and re-run the chunk a row at
    // a time to learn which id collided — inserts every row before the
    // colliding one on the way to the error, and a caller that catches it then
    // commits rows this method never reached `record` for: invisible to the
    // same-tx processors, the snapshot cache, undo and invalidation. One
    // indexed read per chunk is the cheaper half of that trade anyway.
    for (const chunk of chunksOf(built.map(({id}) => id), MAX_IDS_PER_IN_CLAUSE)) {
      const taken = await this.ctx.txDb.getAll<{id: string}>(
        `SELECT id FROM blocks WHERE id IN (${buildInClause(chunk.length)})`,
        chunk,
      )
      if (taken.length > 0) throw new DuplicateIdError(taken[0]!.id)
    }

    // Recorded per chunk, immediately after the statement that wrote it, so a
    // throw part-way leaves exactly the state a loop of `create` calls would:
    // the rows that landed are recorded, and the ones that did not are absent.
    // Recording only at the end left every written row unrecorded if a later
    // chunk threw — a trigger abort, an alias collision — and a caught error
    // then committed them with no processor having seen them.
    let pinned = false
    for (const chunk of chunksOf(built, BULK_INSERT_ROWS_PER_STATEMENT)) {
      await this.ctx.txDb.execute(
        bulkInsertSql(chunk.length),
        chunk.flatMap(({row}) => blockToRowParams(row)),
      )
      // After the first statement that wrote, never before: a call that
      // refuses must not decide the transaction's workspace.
      if (!pinned) { this.pinWorkspace(batchWorkspaceId!); pinned = true }
      for (const {id, row} of chunk) {
        this.markSystemMint(id, opts)
        this.record(id, null, row)
      }
    }
    for (const {row, propertyWrites} of built) await this.writePropertyBagChildren(row, propertyWrites, {})
    return built.map(({id}) => id)
  }

  async createOrGet(
    data: NewBlockData & { id: string },
    opts?: EngineInsertOpts,
  ): Promise<{ id: string; inserted: boolean }> {
    this.checkWorkspace(data.workspaceId)
    const existing = await this.lookup(data.id)

    if (existing === null) {
      await this.requireParentInWorkspace(data.parentId, data.workspaceId)
      this.assertWritableWorkspace(data.workspaceId)
      const row = this.buildNewBlockRow(data.id, data, opts, 'tx.createOrGet')
      const propertyWrites = await this.preparePropertyBagWrite(null, row)
      await this.ctx.txDb.execute(INSERT_SQL, blockToRowParams(row))
      this.markSystemMint(data.id, opts)
      this.pinWorkspace(data.workspaceId)
      this.record(data.id, null, row)
      await this.writePropertyBagChildren(row, propertyWrites, {})
      return {id: data.id, inserted: true}
    }

    if (existing.workspaceId !== data.workspaceId) {
      throw new DeterministicIdCrossWorkspaceError(
        data.id,
        existing.workspaceId,
        data.workspaceId,
      )
    }

    if (existing.deleted) {
      throw new DeletedConflictError(data.id)
    }

    // Live-row hit. No write, no snapshot, no cache mutation, **and no
    // workspace pin** — the spec says `meta.workspaceId` is read from
    // the first WRITE's row (§5.3), and `tx.afterCommit` requires that
    // pin (§5.3 / §5.7). A live-hit alone is not a write: no row_events
    // are emitted, no command_events row claims this workspace. Pinning
    // here would let `tx.afterCommit` fire after a tx whose only effect
    // was a deterministic-id cache lookup, leaving CommittedEvent's
    // `workspaceId: string` contract honest only by accident. We did
    // already validate the live row's workspace_id matches `data.workspaceId`
    // above (cross-workspace throw); that's the defensive check, not a pin.
    return {id: data.id, inserted: false}
  }

  async delete(id: string, opts?: EngineWriteOpts): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    if (before.deleted) return  // already a tombstone — no-op, no second snapshot
    this.assertWritableWorkspace(before.workspaceId)
    await this.updateRow(before, {...before, deleted: true, ...this.metadataPatch(id, before, opts)})
  }

  async restore(id: string, patch?: BlockDataPatch, opts?: EngineWriteOpts): Promise<void> {
    const beforeData = await this.requireExisting(id)
    if (!beforeData.deleted) throw new NotDeletedError(id)
    this.checkWorkspace(beforeData.workspaceId)
    this.assertWritableWorkspace(beforeData.workspaceId)
    const after: BlockData = {
      ...beforeData,
      deleted: false,
      ...(patch?.content !== undefined ? {content: replaceNul(patch.content)} : {}),
      ...(patch?.referenceTargetId !== undefined
        ? {referenceTargetId: patch.referenceTargetId}
        : {}),
      ...(patch?.isFieldForm !== undefined ? {isFieldForm: patch.isFieldForm} : {}),
      // Reference-array canonicalization runs as a same-tx processor
      // (`core.normalizeReferences`) after the user fn returns —
      // see src/data/internals/normalizeReferencesProcessor.ts.
      ...(patch?.references !== undefined ? {references: patch.references} : {}),
      ...(patch?.properties !== undefined ? {properties: patch.properties} : {}),
      ...this.metadataPatch(id, beforeData, opts),
    }
    // Validated before liveness changes; the children follow once the row is live,
    // so the write reuses its tombstoned field rows.
    const propertyWrites = await this.preparePropertyBagWrite(beforeData, after)
    const stored = await this.updateRow(beforeData, after)
    await this.writePropertyBagChildren(stored, propertyWrites, beforeData.properties)
  }

  // ──── Data-field updates ────

  async update(id: string, patch: BlockDataPatch, opts?: EngineWriteOpts): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    const changes = effectivePatch(before, patch)
    if (Object.keys(changes).length === 0) return
    this.assertWritableWorkspace(before.workspaceId)
    const after: BlockData = {...before, ...changes, ...this.metadataPatch(id, before, opts)}
    const propertyWrites = await this.preparePropertyBagWrite(before, after)
    const stored = await this.updateRow(before, after)
    await this.writePropertyBagChildren(stored, propertyWrites, before.properties)
  }

  /** See the `Tx.stampReferenceTarget` contract for the why. Impl note:
   *  leaving the metadata alone is load-bearing — the statement then changes no
   *  upload column, so `blocks_upload_update`'s diff predicate can't fire. No
   *  write / no snapshot when both columns already match. */
  async stampReferenceTarget(
    id: string,
    targetId: string | null,
    isFieldForm: boolean,
  ): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    if (
      (before.referenceTargetId ?? null) === targetId
      && (before.isFieldForm ?? false) === isFieldForm
    ) return
    this.assertWritableWorkspace(before.workspaceId)
    await this.updateRow(before, {...before, referenceTargetId: targetId, isFieldForm})
  }

  derivedReferencesFor(content: string): BlockReference[] | undefined {
    return this.ctx.contentReferencePrefill?.(content)
  }

  async propertyValueChildContents(schema: AnyPropertySchema, encoded: unknown, workspaceId: string) {
    const contents = encodedPropertyValueToChildContents(schema, encoded)
    if (schema.codec.type === 'ref' && typeof encoded === 'string' && encoded !== '') {
      for (const preset of this.ctx.valuePresets?.values() ?? []) {
        const reference = preset.valueChildReference
        if (reference?.matchesSchema(schema)) {
          const content = await reference.resolve(this, workspaceId, encoded)
          if (content) return [{content, referenceTargetId: encoded}]
        }
      }
    }
    return contents.map(content => ({content}))
  }

  // ──── Tree moves ────

  async move(
    id: string,
    target: { parentId: string | null; orderKey: string },
    opts?: EngineWriteOpts,
  ): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    const parent = await this.requireParentInWorkspace(target.parentId, before.workspaceId)
    if (target.parentId === before.parentId && target.orderKey === before.orderKey) return

    // Parent-deleted check must precede the cycle walk. The walk now
    // traverses `parent_id` regardless of `deleted` (#183), so when the
    // target parent is both soft-deleted AND a descendant of `id`, the walk
    // would report a cycle first — masking the typed `ParentDeletedError`
    // contract that callers rely on for "moving under a tombstone". The
    // BEFORE UPDATE trigger also enforces this, but only at write time
    // (after the walk), so the explicit preflight is what keeps the error
    // ordering stable.
    //
    // Gated on `!before.deleted` to match the trigger exactly: it fires only
    // for `NEW.deleted = 0`, deliberately allowing a tombstone to be
    // reparented under another tombstone (`move` never changes `deleted`, so
    // a soft-deleted row stays soft-deleted). The cycle walk below still runs
    // for deleted rows.
    if (!before.deleted && target.parentId !== null && parent?.deleted) {
      throw new ParentDeletedError(target.parentId)
    }

    // §4.7 Layer 1: FK and triggers can't structurally catch cycles, so
    // this engine check is load-bearing. Skipped when the target parent is
    // null (re-rooting can't introduce a cycle) or unchanged.
    if (
      target.parentId !== null &&
      target.parentId !== before.parentId &&
      target.parentId !== id
    ) {
      if (await this.isDescendantOf(target.parentId, id)) {
        throw new CycleError(id, target.parentId)
      }
    } else if (target.parentId === id) {
      throw new CycleError(id, id)
    }

    this.assertWritableWorkspace(before.workspaceId)
    await this.updateRow(before, {
      ...before,
      parentId: target.parentId,
      orderKey: target.orderKey,
      ...this.metadataPatch(id, before, opts),
    })
  }

  // ──── Typed property primitives — the codec boundary sites ────

  async resolvePropertySchema<T>(
    id: string,
    schema: PropertySchema<T>,
  ): Promise<PropertySchema<T>> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    return (await this.propertyWriteTarget(before, schema)).schema
  }

  async setProperty<T>(
    id: string,
    schema: PropertySchema<T>,
    valueOrUpdater: T | ((current: T | undefined) => T),
    opts?: EngineWriteOpts,
  ): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    const target = await this.propertyWriteTarget(before, schema)
    const resolvedSchema = target.schema
    this.assertPropertyWriteScope(resolvedSchema)
    const stored = storedPropertyValue(before.properties, resolvedSchema.name)
    const value = typeof valueOrUpdater === 'function'
      ? (valueOrUpdater as (current: T | undefined) => T)(
        stored === undefined ? undefined : resolvedSchema.codec.decode(stored),
      )
      : valueOrUpdater
    const encoded = resolvedSchema.codec.encode(value)
    // Ahead of the no-op check, not behind it: the cell is derived, so a cell
    // that already equals the value does not mean THIS definition's children
    // back it (#1209). Equality only spares the bag write — except on a
    // deleted owner, whose children its revival rebuilds and under which no
    // live row may be created.
    const unchanged = jsonValuesEqual(stored, encoded)
    if (unchanged && before.deleted) return
    if (!unchanged) this.assertWritableWorkspace(before.workspaceId)
    if (target.storage === 'children') {
      await this.writePropertyValueChild(before, target.schema, encoded)
    }
    if (unchanged) return
    const properties = {...before.properties, [resolvedSchema.name]: encoded}
    await this.writePropertiesBag(id, before, properties, opts)
  }

  /** Eagerly soft-delete the field-row subtree(s) backing `schema` under
   *  `parent` — the removal counterpart to `writePropertyValueChild`. Eager
   *  (not left to the deferred MATERIALIZE pass) because MATERIALIZE diffs the
   *  tx's NET bag change: a key `setProperty`-created then removed in the SAME
   *  tx nets to "no change", so its eagerly-written children would never be
   *  reconciled and PROJECT would reproject the value back. The machinery-aware
   *  `deleteSubtreeAnnouncedInTx` carries any user-authored sub-children down with it
   *  (recoverable via history), matching MATERIALIZE's own removal branch. */
  private async deletePropertyValueChildren(
    parent: BlockData,
    schema: { readonly fieldId: string },
  ): Promise<void> {
    const fieldRows = await this.ctx.txDb.getAll<BlockRow>(
      SELECT_PROPERTY_FIELD_CHILD_SQL,
      [parent.workspaceId, parent.id, schema.fieldId],
    )
    for (const row of fieldRows) {
      await deleteSubtreeAnnouncedInTx(this.propertyChildTx, row.id)
    }
  }

  /** The identical tail of every property-bag write (`setProperty` /
   *  `unsetProperty` / `setProperties`). The three differ only in how they
   *  build `properties` and reconcile children; the cell write itself is one
   *  shape. */
  private async writePropertiesBag(
    id: string,
    before: BlockData,
    properties: Record<string, unknown>,
    opts: EngineWriteOpts | undefined,
  ): Promise<void> {
    this.assertWritableWorkspace(before.workspaceId)
    await this.updateRow(before, {...before, properties, ...this.metadataPatch(id, before, opts)})
  }

  async unsetProperty<T>(
    id: string,
    schema: PropertySchema<T>,
    opts?: EngineWriteOpts,
  ): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    const target = await this.propertyWriteTarget(before, schema)
    const resolvedSchema = target.schema
    this.assertPropertyWriteScope(resolvedSchema)
    if (storedPropertyValue(before.properties, resolvedSchema.name) === undefined) {
      this.recordPropertyUnsets(id, [resolvedSchema.name])
      return
    }
    // Eager child delete, symmetric with setProperty's inline dual-write (see
    // deletePropertyValueChildren for why "rely on the deferred MATERIALIZE
    // pass" is unsound for a key set-then-unset in one tx).
    if (target.storage === 'children') {
      await this.deletePropertyValueChildren(before, target.schema)
    }
    const properties = {...before.properties}
    delete properties[resolvedSchema.name]
    this.assertWritableWorkspace(before.workspaceId)
    await this.writePropertiesBag(id, before, properties, opts)
    this.recordPropertyUnsets(id, [resolvedSchema.name])
  }

  async setProperties(
    id: string,
    changes: {
      readonly set?: readonly AnyPropertyAssignment[]
      readonly unset?: readonly AnyPropertySchema[]
    },
    opts?: EngineWriteOpts,
  ): Promise<void> {
    const before = await this.requireExisting(id)
    this.checkWorkspace(before.workspaceId)
    // Resolve + scope-check EVERY schema before any mutation, so the whole
    // batch fails atomically on an unresolvable/mis-scoped entry rather than
    // half-applying. Resolution also collapses each schema to its canonical
    // stored name (the bag key), so aliased/plain handles land on one key.
    const sets = []
    for (const assignment of changes.set ?? []) {
      const target = await this.propertyWriteTarget(before, assignment.schema)
      this.assertPropertyWriteScope(target.schema)
      sets.push({target, value: assignment.value})
    }
    const unsets = []
    for (const schema of changes.unset ?? []) {
      const target = await this.propertyWriteTarget(before, schema)
      this.assertPropertyWriteScope(target.schema)
      unsets.push(target)
    }
    // Apply the delta on a copy of the current bag: sets first, then unsets, so
    // a key named in BOTH lists ends up removed (unset wins — an explicit
    // caller intent to clear takes precedence over a stale set in the batch).
    const properties = {...before.properties}
    const unsetNames = new Set(unsets.map(target => target.schema.name))
    // Encode only the sets that SURVIVE the unsets. A key named in BOTH lists is
    // cleared (unset wins), so encoding its discarded — possibly stale/invalid —
    // set value (NaN for a number, a removed enum option) would throw the whole
    // batch instead of applying the explicit clear. Symmetric with the child
    // dual-write below, which already skips unset-shadowed sets.
    for (const {target: {schema}, value} of sets) {
      if (!unsetNames.has(schema.name)) properties[schema.name] = schema.codec.encode(value)
    }
    for (const name of unsetNames) delete properties[name]
    // Eager child dual-write, symmetric with setProperty/unsetProperty. The
    // sets that survive (a key in both lists was removed above) converge even
    // in a net no-op batch, on the terms setProperty states. Unsets stay
    // behind the no-op check: removal is the destructive direction, and a
    // no-op batch removed nothing the cell shows.
    const unchanged = jsonValuesEqual(before.properties, properties)
    if (unchanged && before.deleted) {
      this.recordPropertyUnsets(id, unsetNames)
      return
    }
    if (!unchanged) this.assertWritableWorkspace(before.workspaceId)
    // Once per stored name: a list write removes against `before`, and a second
    // pass over one name would spend that removal again on an unseen row.
    const childWrites = new Map<string, AnyPropertySchema & {readonly fieldId: string}>()
    for (const {target} of sets) {
      if (target.storage === 'children' && !unsetNames.has(target.schema.name)) {
        childWrites.set(target.schema.name, target.schema)
      }
    }
    for (const schema of childWrites.values()) {
      // The bag above already holds this key's ENCODED value — encoding it
      // a second time here is both waste and a chance to disagree.
      await this.writePropertyValueChild(before, schema, properties[schema.name])
    }
    if (unchanged) {
      this.recordPropertyUnsets(id, unsetNames)
      return
    }
    for (const target of unsets) {
      if (target.storage === 'children') await this.deletePropertyValueChildren(before, target.schema)
    }
    await this.writePropertiesBag(id, before, properties, opts)
    this.recordPropertyUnsets(id, unsetNames)
  }

  async getProperty<T>(id: string, schema: PropertySchema<T>): Promise<T> {
    const data = await this.requireExisting(id)
    return getResolvedProperty(
      this.propertySchemaResolverFor(data.workspaceId), data.properties, schema)
  }

  // ──── Composition ────

  async run<Args, R>(mutator: Mutator<Args, R>, args: Args): Promise<R> {
    const registered = this.ctx.mutators.get(mutator.name)
    if (registered === undefined) throw new MutatorNotRegisteredError(mutator.name)
    // Sub-mutator scope must equal tx scope (spec §10.2). Resolve the
    // sub's scope from args (it may be a function form).
    const subScope: ChangeScope =
      typeof registered.scope === 'function'
        ? registered.scope(args as never)
        : registered.scope
    if (subScope !== this.meta.scope) {
      throw new Error(
        `tx.run scope mismatch: tx is "${this.meta.scope}", mutator "${mutator.name}" requires "${subScope}"`,
      )
    }
    // Record the call BEFORE running so even a throwing mutator's
    // call appears in command_events.mutator_calls — the pipeline
    // discards mutatorCalls on rollback alongside snapshots/afterCommit
    // jobs, so this is only audited on commit anyway.
    this.ctx.mutatorCalls.push({name: mutator.name, args})
    // Execute against the same Tx — sub-mutator's writes go through
    // immediately and are visible to subsequent reads via SQL.
    return await registered.apply(this, args as never) as R
  }

  // ──── Within-tx tree primitives ────

  async childrenOf(
    parentId: string | null,
    workspaceId?: string,
    options?: {propertyChildren?: PropertyChildrenView},
  ): Promise<BlockData[]> {
    let data: BlockData[]
    if (parentId === null) {
      // SQL `parent_id = NULL` never matches; use `IS NULL`. Scope to
      // a workspace by one of: explicit arg → pinned meta → throw.
      // Cross-workspace root listings would let kernel-mutator
      // sibling-position helpers compute order against rows from
      // another workspace (and `move({parentId: null, position:
      // {before, siblingId}})` could even target a different
      // workspace's sibling) — never safe, so we refuse rather than
      // fall back to "all roots." Callers that read a sibling/parent
      // first know the right workspace and pass it explicitly; the
      // pinned-meta fallback covers post-first-write callers.
      const ws = workspaceId ?? (this.workspacePinned ? this.meta.workspaceId : null)
      if (ws === null) {
        throw new WorkspaceNotPinnedError()
      }
      const rows = await this.ctx.txDb.getAll<BlockRow>(SELECT_ROOT_SIBLINGS_SQL, [ws])
      data = rows.map(this.hydrate)
    } else {
      data = await this.liveChildrenOf(parentId)
    }
    // Default is the structural view (EVERY child); `propertyChildren: 'none'`
    // is the display view. Not flip-gated — it is the in-tx twin of
    // VISIBLE_CHILDREN_SQL and must answer the same question, and the
    // backfill mints field rows before the flip. Root listings are exempt:
    // a field row is a child of the block that OWNS the property, so a
    // marked workspace-root row is user content.
    // The predicate is flat by design — it needs no ancestry exemption. Only
    // `::` rows can classify, so a ref-typed VALUE pointing at a definition is
    // never misread, and a marked row inside a property subtree IS machinery
    // and filters like any other, at any depth.
    const view = options?.propertyChildren ?? 'all'
    if (parentId === null || view === 'all' || data.length === 0) return data
    if (!data.some(row => row.isFieldForm === true)) return data
    const rowsWorkspaceId = data[0]!.workspaceId
    const classifier: PropertyRowClassifier = {
      isFieldDefinition: this.isFieldDefinitionCheckerFor(rowsWorkspaceId),
      isOutlineSkipped: fieldId => this.ctx.outlineSkippedFieldIdsFor(rowsWorkspaceId).has(fieldId),
    }
    return data.filter(row => !isLeftOutOfChildrenView(row, view, classifier))
  }

  /** The live children of a non-null parent, in order. */
  private async liveChildrenOf(parentId: string): Promise<BlockData[]> {
    const listed = this.listedChildren.get(parentId)
    if (listed) {
      return [...listed].map(id => parseBlockRow(this.rows.get(id)!))
        .sort((a, b) => siblingPrecedes(a, b) ? -1 : 1)
    }
    const writes = this.writes
    const rows = await this.ctx.txDb.getAll<BlockRow>(SELECT_CHILDREN_SQL, [parentId])
    // A write recorded while this was read may be missing from it.
    if (writes === this.writes) this.listedChildren.set(parentId, new Set(rows.map(row => row.id)))
    return rows.map(this.hydrate)
  }

  async hasChildren(parentId: string, opts?: {includeDeleted?: boolean}): Promise<boolean> {
    const sql = opts?.includeDeleted ? SELECT_HAS_CHILD_INCLUDING_DELETED_SQL : SELECT_HAS_CHILD_SQL
    const row = await this.ctx.txDb.getOptional<{one: number}>(sql, [parentId])
    return row !== null
  }

  async adjacentSibling(
    anchor: SiblingAnchor,
    direction: SiblingDirection,
  ): Promise<BlockData | null> {
    const params = anchor.parentId === null
      ? [anchor.workspaceId, anchor.orderKey, anchor.orderKey, anchor.id]
      : [anchor.parentId, anchor.orderKey, anchor.orderKey, anchor.id]
    const sql = anchor.parentId === null
      ? direction === 'after'
        ? SELECT_NEXT_ROOT_SIBLING_SQL
        : SELECT_PREVIOUS_ROOT_SIBLING_SQL
      : direction === 'after'
        ? SELECT_NEXT_CHILD_SIBLING_SQL
        : SELECT_PREVIOUS_CHILD_SIBLING_SQL
    const row = await this.ctx.txDb.getOptional<BlockRow>(sql, params)
    return row === null ? null : this.hydrate(row)
  }

  async parentOf(childId: string): Promise<BlockData | null> {
    const row = await this.ctx.txDb.getOptional<BlockRow>(SELECT_PARENT_SQL, [childId])
    return row === null ? null : this.hydrate(row)
  }

  async isDescendantOf(id: string, potentialAncestorId: string): Promise<boolean> {
    const hit = await this.ctx.txDb.getOptional<{hit: number}>(
      IS_DESCENDANT_OF_SQL,
      [id, potentialAncestorId],
    )
    return hit !== null
  }

  async aliasLookup(alias: string, workspaceId: string): Promise<BlockData | null> {
    // Defensive: both args are required for a meaningful lookup, but a
    // bad caller passing '' would otherwise match a row whose alias
    // entry was '' (block_aliases stores empty strings; see the
    // block_aliases trigger doc in clientSchema.ts). Return null so
    // the callsite doesn't accidentally treat an empty match as a
    // claimant.
    if (alias === '' || workspaceId === '') return null
    const row = await this.ctx.txDb.getOptional<BlockRow>(
      SELECT_BLOCK_BY_ALIAS_IN_WORKSPACE_SQL,
      [workspaceId, alias],
    )
    return row === null ? null : this.hydrate(row)
  }

  async aliasesOf(blockId: string): Promise<string[]> {
    if (blockId === '') return []
    const rows = await this.ctx.txDb.getAll<{alias: string}>(
      // Ordered so two callers (and two devices) see the same list; the index
      // itself carries no order, and the bag's own order is restored by
      // callers that care which name reads as primary.
      'SELECT alias FROM block_aliases WHERE block_id = ? ORDER BY alias',
      [blockId],
    )
    return rows.map(row => row.alias)
  }

  async aliasClaimants(alias: string, workspaceId: string): Promise<BlockData[]> {
    // Same defensive empty-arg gate as `aliasLookup`: `block_aliases`
    // stores empty strings, so a bad caller would otherwise get real rows.
    if (alias === '' || workspaceId === '') return []
    const rows = await this.ctx.txDb.getAll<BlockRow>(
      SELECT_BLOCKS_BY_ALIAS_IN_WORKSPACE_SQL,
      [workspaceId, alias],
    )
    return rows.map(this.hydrate)
  }

  hasLiveReferrer(targetId: string, workspaceId: string): Promise<boolean> {
    return readHasLiveReferrer(this.ctx.txDb, targetId, workspaceId)
  }

  // ──── Post-commit scheduling ────

  afterCommit<P extends string>(
    processorName: P,
    args: unknown,
    options?: { delayMs?: number },
  ): void {
    if (!this.workspacePinned) throw new WorkspaceNotPinnedError()
    // Validate the target at enqueue time (spec §5.7). Failures here
    // propagate out of the user fn into the writeTransaction's rollback,
    // surfacing the bug to the caller cleanly. Three checks:
    //   1. processor must be registered (typo / stale plugin → throw)
    //   2. processor must be explicit-watching (field-watch processors
    //      don't take scheduledArgs and can't be scheduled)
    //   3. scheduledArgs must parse against the processor's schema
    // Skipping these and warning at dispatch time would silently lose
    // the work after the originating tx had already committed.
    const processor = this.ctx.processors.get(processorName)
    if (processor === undefined) {
      throw new ProcessorNotRegisteredError(processorName)
    }
    if (processor.watches.kind !== 'explicit') {
      throw new Error(
        `tx.afterCommit("${processorName}") — processor watches.kind = "${processor.watches.kind}"; only "explicit" processors accept scheduled jobs`,
      )
    }
    // .parse throws on shape mismatch — propagates as above.
    // TypeScript can't narrow the discriminated union through the
    // `AnyPostCommitProcessor = PostCommitProcessor<any>` alias
    // because `any` collapses the discriminator; the runtime check
    // above is the actual guard.
    const schema = (processor as {scheduledArgsSchema: {parse: (x: unknown) => unknown}}).scheduledArgsSchema
    const validatedArgs = schema.parse(args)
    this.ctx.afterCommitJobs.push({
      processorName,
      args: validatedArgs,
      delayMs: options?.delayMs,
    })
  }

  emitEvent<P extends string>(name: P, payload: SameTxEventPayload<P>, workspaceId?: string): void {
    if (workspaceId !== undefined) {
      this.assertWritableWorkspace(workspaceId)
      this.pinWorkspace(workspaceId)
    }
    if (!this.workspacePinned) throw new WorkspaceNotPinnedError()
    this.ctx.sameTxEvents.push({name, payload})
  }

  // ──── Engine-internal raw row applier (UndoManager only) ────

  /** Whether any row of an entry was written since, in a part the entry also
   *  changed (`replayConflicts`): such an entry restores its far side whole.
   *  Read before the replay writes anything. */
  async replayEntryConflicts(
    rows: readonly ReplayRow[],
  ): Promise<boolean> {
    for (const {id, target, from} of rows) {
      if (target === null) continue
      const current = await this.get(id)
      if (current !== null && replayConflicts(current, from, target)) return true
    }
    return false
  }

  /** The rows of an entry whose whole-block reference resolved after the entry
   *  left them, as they are now. Resolving a property value's row also wrote its
   *  owner's cell, in a transaction the entry does not hold. Read before the
   *  replay writes anything. */
  async replayRowsResolvedSince(
    rows: readonly ReplayRow[],
  ): Promise<BlockData[]> {
    const resolved: BlockData[] = []
    for (const {id, from} of rows) {
      if (from === null) continue
      const current = await this.get(id)
      if (current !== null && current.content === from.content
        && (current.referenceTargetId ?? null) !== (from.referenceTargetId ?? null)) resolved.push(current)
    }
    return resolved
  }

  /** Every live row that points at `targetId`, as it is now. */
  async rowsLinkedTo(targetId: string, workspaceId: string): Promise<BlockData[]> {
    const rows = await this.ctx.txDb.getAll<BlockRow>(
      SELECT_LIVE_ROWS_LINKED_TO_SQL, [workspaceId, targetId, workspaceId, targetId])
    return rows.map(this.hydrate)
  }

  /** Refuse a replay that left a parent cycle: `applyRaw` skips `move`'s
   *  cycle walk, and a row it puts back under its old parent can find that
   *  parent moved beneath it since. Run once, after every row of the entry is
   *  applied, over the rows this tx reparented. */
  async assertReplayAcyclic(): Promise<void> {
    for (const [id, {before, after}] of this.ctx.snapshots) {
      if (!after || after.parentId === null || after.parentId === before?.parentId) continue
      if (await this.isDescendantOf(after.parentId, id)) throw new CycleError(id, after.parentId)
    }
  }

  /** Drive the row at `id` to `target` (or soft-delete if target is null).
   *  With `merge`, only the parts the entry changed between `from` (its other
   *  side) and `target` — see `replayMerge.ts`; every other part keeps its
   *  current value. Bypasses the public primitives — intentionally — because
   *  undo replay restores arbitrary snapshot state that the narrow patch
   *  shape of `tx.update` can't express (e.g. `parent_id` + `order_key`
   *  + `deleted` flipping in one write). Spec §10 step 7 + the
   *  BlockDataPatch comment in `api/blockData.ts`.
   *
   *  `move`'s checks don't run per row: the parent-deleted trigger still
   *  fires (`Repo._replay` retries around it) and the cycle walk runs once
   *  per entry (`assertReplayAcyclic`). The
   *  workspace-invariant trigger still fires on UPDATE-of-parent_id, so
   *  the storage-level guarantee holds. `updatedAt` / `updatedBy` are
   *  stamped to the replay tx's user + now() — a redo at 10:01 by user
   *  B is correctly attributed to B@10:01, not the original write.
   *
   *  Captures `(currentRow, applied)` into the snapshots map so the
   *  pipeline's commit-walk updates the cache and fires handles for the
   *  rolled-back row.
   *
   *  Exactness depends on the commit pipeline SKIPPING its same-tx
   *  processor pass for replay txs (`runTx`'s `isReplay`, threaded from
   *  `Repo._replay`). `applyRaw`'s write is still a field change in the
   *  replay tx, so without that gate a value-deriving same-tx processor
   *  would re-derive and override the restore — leaving the row at a
   *  derived value, not `target` (#187).
   *
   *  The row-level triggers (e.g. the parent-liveness check) still fire
   *  per statement and can reject an intermediate replay state even
   *  though the target state is valid — `applyRaw` itself does no
   *  ordering or retry around that; callers own it (see
   *  `replayApplicationOrder` in txSnapshots.ts). */
  async applyRaw(id: string, target: BlockData | null, from: BlockData | null, merge: boolean): Promise<void> {
    const beforeData = await this.lookup(id)
    const now = this.ctx.now()
    const userId = this.meta.user.id

    if (target === null) {
      // Inverse of a `create`: original tx wrote a new row; undo
      // soft-deletes it. If the row vanished out from under us (v1
      // doesn't hard-delete, so this is mostly defensive) or was
      // already tombstoned, nothing to do.
      if (beforeData === null || beforeData.deleted) return
      await this.updateRow(beforeData, {
        ...beforeData,
        deleted: true,
        // Row-version stays locally monotonic (invariant I3) even on undo: a
        // device whose clock trails the server's ratcheted stamp must not
        // regress it. Undo IS a user action → fresh display stamp.
        updatedAt: Math.max(now, beforeData.updatedAt + 1),
        userUpdatedAt: now,
        updatedBy: userId,
      })
      return
    }

    if (beforeData === null) {
      // Row missing — re-INSERT to restore it. v1 has no hard-delete
      // primitive, so reaching here means the row was purged through
      // some non-tx path; we still try to restore. Engine fields
      // (createdAt/createdBy/updatedAt/updatedBy) come from the
      // captured target.
      //
      // NOT gated by `blockIdPolicy` (issue #456), deliberately: this
      // restores an id that already existed, it does not mint one. Under a
      // strict Repo the only way a non-canonical id reaches an undo snapshot
      // is a path the contract already exempts — a sync-materialized row, or
      // the trusted `eval` escape hatch. Gating here would not prevent that
      // id from existing (it is already in the user's data); it would only
      // make UNDO fail on it, turning a tolerated foreign id into lost user
      // history. Restore is not a write boundary, for the same reason sync
      // apply isn't.
      const inserted: BlockData = {
        ...target,
        updatedAt: now,
        // Undo IS a user action; also overrides a pre-migration snapshot's
        // missing `userUpdatedAt` (the `...target` spread would carry undefined).
        userUpdatedAt: now,
        updatedBy: userId,
      }
      await this.ctx.txDb.execute(INSERT_SQL, blockToRowParams(inserted))
      this.pinWorkspace(target.workspaceId)
      this.record(id, null, inserted)
      return
    }

    // Row exists: with `merge`, restore the parts of it the entry changed,
    // onto the row as it is now (`replayTarget`); else the far side whole.
    // That includes the local derived columns: same-tx processors are skipped
    // on replay (`isReplay`), so the snapshot is their only source (invariants
    // index: "undo restores what processors won't re-derive").
    // workspace_id, id, created_at, created_by
    // are immutable by contract (§4.1.1); updated_at / updated_by stamp the
    // replay action.
    await this.updateRow(beforeData, {
      ...(merge ? replayTarget(beforeData, from, target) : target),
      // Locally monotonic row-version (invariant I3) — see the soft-delete
      // branch above. Undo IS a user action → fresh display stamp (also
      // overrides a pre-migration snapshot's missing `userUpdatedAt`).
      updatedAt: Math.max(now, beforeData.updatedAt + 1),
      userUpdatedAt: now,
      updatedBy: userId,
    })
  }

  // ──── Internal helpers ────

  /** Enforce the single-workspace transaction invariant without deciding
   *  whether this workspace may be written by this transaction. */
  private checkWorkspace(workspaceId: string): void {
    if (this.workspacePinned && this.meta.workspaceId !== workspaceId) {
      throw new WorkspaceMismatchError(this.meta.workspaceId!, workspaceId)
    }
  }

  /** Assert write admission without pinning the transaction. Call after the
   *  primitive has established that it will actually mutate, preserving
   *  read-only and idempotent paths for retained workspace registries. */
  assertWritableWorkspace(workspaceId: string): void {
    this.checkWorkspace(workspaceId)
    const scope = this.ctx.writableWorkspace
    if (scope !== null && scope.workspaceId !== workspaceId) {
      throw new WorkspaceRegistryUnavailableError(scope.workspaceId, workspaceId)
    }
  }

  /** Pin the tx's workspace_id from the first successful primitive.
   *  Idempotent. Mutates `this.meta` so external readers see the pin. */
  private pinWorkspace(workspaceId: string): void {
    if (this.workspacePinned) return
    ;(this.meta as { workspaceId: string }).workspaceId = workspaceId
    this.workspacePinned = true
  }

  /** Record that `id` was just system-minted in this tx, so same-tx
   *  follow-up shaping writes (`setProperty` / `addTypeInTx` / …) keep its
   *  `updated_at` pinned at the `0` pristine sentinel instead of advancing it
   *  (see `metadataPatch` and `systemMintedIds`). Without this, the same-tx
   *  shaping a deterministic-id mint does — and the upload compactor's
   *  PUT+PATCH fusion — would overwrite the `0`, so the sentinel the reconcile
   *  gate lets yield to the server would never exist. No-op unless
   *  `opts.systemMint` — and `systemMint` is insert-only at the type level
   *  ({@link TxInsertOpts}), so this is only ever reached while MINTING a row,
   *  never from a later `update` promoting one. */
  private markSystemMint(id: string, opts: EngineInsertOpts | undefined): void {
    if (opts?.systemMint) this.systemMintedIds.add(id)
  }

  /** Metadata stamps for a content-changing write to `id`.
   *  - `updatedAt` (the row-version / sync-gate discriminator) ALWAYS advances
   *    and is locally monotonic (invariant I3): `max(now, before.updatedAt + 1)`,
   *    so a fresh local edit can never stamp at or below the row's current
   *    version even when the server has ratcheted ahead of this device's clock.
   *    EXCEPT ids system-minted in THIS tx, held at the `0` pristine sentinel
   *    (see `markSystemMint`).
   *  - `userUpdatedAt` (display) + `updatedBy` advance only on a real user
   *    edit; a `{skipMetadata}` bookkeeping write leaves them untouched while
   *    still advancing `updatedAt`. `updatedBy` is now a plain user-pair field
   *    (no `system:` prefix) — the gate reads `updatedAt === 0` for pristineness. */
  private metadataPatch(
    id: string,
    before: BlockData,
    opts?: EngineWriteOpts,
  ):
    | {updatedAt: number}
    | {updatedAt: number; userUpdatedAt: number; updatedBy: string} {
    const now = this.ctx.now()
    const updatedAt = this.systemMintedIds.has(id) ? 0 : Math.max(now, before.updatedAt + 1)
    if (opts?.skipMetadata) return {updatedAt}
    if (!this.userWritesFinished && !opts?.[derivedWrite]) this.userWrittenIds.add(id)
    return {updatedAt, userUpdatedAt: now, updatedBy: this.meta.user.id}
  }

  /** Build a fresh BlockData for the engine's insert paths.
   *  Engine sets all metadata columns from tx_context unless
   *  `opts.skipMetadata` (used only by bookkeeping writes).
   *
   *  `opts.systemMint` marks the row as a speculative default the reconcile
   *  gate can let yield: it stamps `updated_at = 0` (the pristine sentinel the
   *  gate's stamp-0 exemption recognizes), while `created_by` / `updated_by`
   *  stay the REAL user — authorship is no longer the discriminator (the gate
   *  reads `updated_at === 0`, not a `system:` prefix). The first real edit in
   *  a later tx ratchets `updated_at` off 0 via `metadataPatch`'s I3 floor. */
  private buildNewBlockRow(
    id: string,
    data: NewBlockData,
    opts: EngineInsertOpts | undefined,
    context: string,
  ): BlockData {
    // The block-id shape contract (issue #456). EVERY minting path builds its
    // row here, so every id this engine brings into existence is checked once,
    // by construction, rather than at each of the N call sites that can supply
    // one. Stated as a property rather than a list of the paths there happen
    // to be today: a new one that does not come through here is the violation,
    // and a list would instead just go quietly out of date (it did, when bulk
    // insert became the third).
    //
    // `applyRaw`'s re-INSERT is the one statement that inserts a row without
    // coming here, and is deliberately NOT gated — see the note at its
    // missing-row branch.
    //
    // Checked on the RESOLVED id, not on `data.id`: the invariant is a
    // property of the ROW, so a Repo wired with a `newId` that mints
    // something non-canonical is just as much a violation as a caller passing
    // one, and should fail the same way instead of writing a row the guard
    // claims cannot exist.
    if (this.ctx.blockIdPolicy === 'canonical') assertCanonicalBlockId(id, context)
    const now = this.ctx.now()
    const userId = this.meta.user.id
    // `updated_at` is the row-version. A speculative `systemMint` default and a
    // `skipMetadata` bookkeeping create are born at the `0` pristine sentinel so
    // the reconcile gate lets the server win; a normal create starts at `now`.
    const updatedAt = opts?.skipMetadata || opts?.systemMint ? 0 : now
    if (!this.userWritesFinished && !opts?.skipMetadata && !opts?.systemMint && !opts?.[derivedWrite]) this.userWrittenIds.add(id)
    // `sourceTimestamps` (import/restore) stamps the origin + display fields
    // from a trusted external source while leaving `updated_at` engine-owned
    // above. Suppressed under `skipMetadata` — a 0-sentinel bookkeeping insert
    // has no source provenance.
    const source = opts?.skipMetadata ? undefined : opts?.sourceTimestamps
    const createdAt = opts?.skipMetadata ? 0 : source?.createdAt ?? now
    const createdBy = opts?.skipMetadata ? '' : userId
    // `updated_by` is a plain user-pair field — the real user even for a
    // systemMint (no more `system:` prefix; the gate reads `updated_at === 0`).
    const updatedBy = opts?.skipMetadata ? '' : userId
    return {
      id,
      workspaceId: data.workspaceId,
      parentId: data.parentId,
      referenceTargetId: data.referenceTargetId ?? null,
      isFieldForm: data.isFieldForm ?? false,
      orderKey: data.orderKey,
      content: replaceNul(data.content ?? ''),
      properties: data.properties ?? {},
      // Same-tx `core.normalizeReferences` canonicalizes after the
      // user fn returns; empty default is already canonical so the
      // common (no-refs) insert path is a same-tx no-op.
      references: data.references ?? [],
      createdAt,
      updatedAt,
      // Display "last edited" = creation moment for every create, including the
      // `0`-versioned pristine/bookkeeping rows (so they never show 1970) —
      // unless an import/restore sourced it from the original edit-time.
      userUpdatedAt: source?.userUpdatedAt ?? now,
      createdBy,
      updatedBy,
      deleted: false,
    }
  }

  private async requireExisting(id: string): Promise<BlockData> {
    const row = await this.lookup(id)
    if (row === null) throw new BlockNotFoundError(id)
    return row
  }

  /** Child half of the §5 dual-write: find-or-create the field row
   *  (`::((fieldId))` + fieldId in the local column) and reconcile its value
   *  children to the value — one child for a scalar, one per MEMBER for a
   *  multi-valued property. Identity comes from the resolved schema (never a
   *  synthetic name-derived id).
   *
   *  The value-children half is `reconcileFieldValueChildren`, shared with the
   *  deferred materialize processor: the eager and deferred writers must not
   *  be able to disagree about what a cell value's children are, and the
   *  divergence rules they have to get right (which extra rows are a surfaced
   *  conflict, which are removed members) live there rather than twice here.
   *
   *  Field/value rows are synced data — created and updated with REAL
   *  metadata, never the parent write's {skipMetadata}. Their derived writer
   *  excludes them from user intent while the eager
   *  dual-write and the deferred materialize processor stamp them
   *  identically. */
  private async writePropertyValueChild(
    parent: BlockData,
    schema: AnyPropertySchema & {readonly fieldId: string},
    encoded: unknown,
  ): Promise<void> {
    if (this.revivedInThisTx(parent)) {
      await materializePropertyChildrenForExistingRow(
        this.propertyChildTx,
        {...parent, properties: {...parent.properties, [schema.name]: encoded}},
        // The written name only: other names in the rows this revives are
        // untouched by the write, and the deferred revival owns those.
        {resolveNameSchema: name => name === schema.name ? schema : undefined},
        [schema.name], {revive: this.ctx.revivalHistory, previous: parent.properties},
      )
      return
    }
    const fieldRows = await this.ctx.txDb.getAll<BlockRow>(
      SELECT_PROPERTY_FIELD_CHILD_SQL,
      [parent.workspaceId, parent.id, schema.fieldId],
    )
    const fieldRow = await upsertFieldRow(
      this.propertyChildTx, parent, schema.fieldId, fieldRows.map(this.hydrate),
    )
    await reconcileFieldValueChildren(
      this.propertyChildTx, fieldRow, schema, encoded, {previous: storedPropertyValue(parent.properties, schema.name)},
    )
  }

  private async requireParentInWorkspace(
    parentId: string | null,
    childWorkspaceId: string,
  ): Promise<{deleted: boolean} | null> {
    if (parentId === null) return null
    const parent = await this.lookup(parentId)
    if (parent === null) throw new ParentNotFoundError(parentId)
    if (parent.workspaceId !== childWorkspaceId) {
      throw new ParentWorkspaceMismatchError(parentId, parent.workspaceId, childWorkspaceId)
    }
    return {deleted: parent.deleted}
  }
}

/** Detect SQLite UNIQUE-constraint failures on `blocks.id`. SQLite's
 *  error messages embed the column name, so a string-match is the
 *  reliable signal in practice. The shape `'UNIQUE constraint failed:
 *  blocks.id'` covers the SQLite C error and the better-sqlite3 wrapper
 *  thereof. */
const isUniqueConstraint = (e: unknown, columnFqn: string): boolean => {
  if (e === null || typeof e !== 'object') return false
  const msg = (e as {message?: unknown}).message
  return typeof msg === 'string' && msg.includes(`UNIQUE constraint failed: ${columnFqn}`)
}

/** Build the initial `meta` for a tx — used by the pipeline at the
 *  start of `repo.tx`. The workspaceId starts null; the first write
 *  primitive pins it. */
export const newTxMeta = (params: {
  txId: string
  scope: ChangeScope
  source: TxSource
  user: User
  description?: string
  context?: TxMeta['context']
}): TxMeta => ({
  context: params.context,
  txId: params.txId,
  scope: params.scope,
  source: params.source,
  user: params.user,
  description: params.description,
  workspaceId: null,
})
