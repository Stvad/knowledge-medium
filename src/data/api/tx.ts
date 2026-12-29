import type {
  BlockData,
  BlockDataPatch,
  BlockReference,
  NewBlockData,
} from './blockData'
import type { ChangeScope, TxSource } from './changeScope'
import type { AnyPropertyAssignment, AnyPropertySchema, PropertySchema } from './propertySchema'
import type { User } from './user'

/** Which property children a child listing shows: `'all'` every one (the
 *  structural view), `'non-hidden'` the field rows whose definition is not
 *  hidden, `'none'` no recognized field row. Also the outline's
 *  `PropertyDisplayMode`. */
export type PropertyChildrenView = 'all' | 'non-hidden' | 'none'

/** Per-write opt: skip the engine's automatic `updatedAt`/`updatedBy` bump
 *  (and `createdAt`/`createdBy` on `tx.create`). Used by bookkeeping writes
 *  whose state isn't user intent — e.g. parseReferences updating
 *  `references`. User-facing mutators should not set this. */
export interface TxWriteOpts {
  skipMetadata?: boolean
}

/** Insert-only opts (`tx.create` / `tx.createOrGet`). `systemMint` is
 *  deliberately NOT on the shared {@link TxWriteOpts}: a row may only be
 *  born as a speculative engine default, never *promoted* into one by a
 *  later update — so `tx.update(..., {systemMint})` is a type error by
 *  construction. When set, the inserted row stamps `updated_at = 0` (the
 *  pristine sentinel the reconcile gate's stamp-0 exemption lets yield to the
 *  server); `created_by` / `updated_by` stay the REAL user (authorship is no
 *  longer the discriminator). Same-tx follow-up writes HOLD `updated_at` at 0
 *  rather than advancing it — so the `addTypeInTx` / `setProperty` shaping
 *  every deterministic-id mint does uploads as one pristine default. The first
 *  real edit in a LATER tx ratchets the row-version off 0. Ignored alongside
 *  `skipMetadata` (a system mint is not a metadata-skipping bookkeeping write). */
export interface TxInsertOpts extends TxWriteOpts {
  systemMint?: boolean
  /** Import/restore path: stamp `created_at` (origin) + `user_updated_at`
   *  (display "last edited") from a trusted external source — e.g. Roam
   *  `create-time` / `edit-time` — instead of `now()`. The row-version
   *  `updated_at` is NEVER sourced: it stays the engine's monotonic sync
   *  discriminator (born at `now`, or `0` under `systemMint`), so a
   *  historical value can surface in display/recency without regressing the
   *  server-enforced sync gate. `created_by` / `updated_by` stay the real
   *  acting user (external author ids don't map to our user ids). Ignored
   *  alongside `skipMetadata` (a 0-sentinel bookkeeping insert carries no
   *  source provenance). */
  sourceTimestamps?: {createdAt: number; userUpdatedAt: number}
}

/** Plugin-owned context captured for one transaction or a bound Repo host. */
// eslint-disable-next-line @typescript-eslint/no-empty-object-type
export interface TransactionContext { /* augmented by plugins */ }

/** Tx metadata exposed to mutators / processor `apply` bodies.
 *  - `txId` — uuid for this tx; written into `command_events.tx_id` and
 *    every `row_events.tx_id` for this tx.
 *  - `workspaceId` — pinned by the first write in the tx (see the
 *    single-workspace invariant in §5.3); `null` until the first write
 *    lands. `tx.afterCommit` throws `WorkspaceNotPinnedError` if called
 *    before that. */
export interface TxMeta {
  context?: Readonly<TransactionContext>
  description?: string
  scope: ChangeScope
  user: User
  txId: string
  source: TxSource
  workspaceId: string | null
}

export type SiblingDirection = 'before' | 'after'

export interface SiblingAnchor {
  id: string
  workspaceId: string
  parentId: string | null
  orderKey: string
}

/** Forward declarations — these come from `mutator.ts` / `processor.ts`
 *  but are referenced by the Tx interface. */
import type { Mutator } from './mutator'
import type { ScheduledArgsFor } from './processor'
import type { SameTxEventPayload, SameTxReadDb } from './sameTxProcessor'

/** Named value links carry the alias target resolved for their proposed content. */
export type ProposedValueChild = Pick<BlockData, 'content' | 'referenceTargetId'>

/** Transactional session. Reads use the current write lock and writes go through the tracked primitives. */
export interface Tx {
  // ──── Reads ────

  /** Read extension-owned data under this write lock. Use the Tx primitives for writes. */
  readonly readDb: SameTxReadDb

  /** Read with read-your-own-writes; null for a missing row. A row this tx has
   *  already read or written is answered without a query. The object is the
   *  caller's own: changing it changes no later read. */
  get(id: string): Promise<BlockData | null>

  /** Sync read: tx-private snapshots map first (own writes in this tx),
   *  then the shared (pre-tx) cache. Returns null if neither has it.
   *  Repeated peeks of the same written version return the same immutable
   *  snapshot. The shared cache is mutated only on commit walk (v4.24), so
   *  outside-tx readers never observe in-flight tx state. */
  peek(id: string): BlockData | null

  // ──── Lifecycle ────

  /** Assert that a workspace may be written by this transaction without
   *  pinning it. Use before expensive preparation that will lead to writes. */
  assertWritableWorkspace(workspaceId: string): void

  /** Insert a new block. Throws `DuplicateIdError` on PK conflict.
   *  The engine preflights non-null parents and throws
   *  `ParentNotFoundError` / `ParentWorkspaceMismatchError` before the
   *  storage trigger's collapsed parent/workspace constraint can surface.
   *  Soft-deleted-parent is a kernel-mutator UX rule and does NOT fire on
   *  raw `tx.create` — see §4.7 Layer 1 (v4.30). */
  create(data: NewBlockData, opts?: TxInsertOpts): Promise<string>

  /** `create` for a caller that already knows its whole write set: one
   *  batched parent check and one multi-row INSERT per chunk in place of a
   *  SELECT and an INSERT per row. Same refusals, same id policy, same
   *  `record` per row, so the same-tx processors see exactly what they would
   *  see one at a time.
   *
   *  A row may name a parent created earlier in the SAME call, so rows are
   *  inserted in the order given and a forward reference is a
   *  `ParentNotFoundError`. Returns the ids in that order. */
  createMany(rows: readonly NewBlockData[], opts?: TxInsertOpts): Promise<string[]>

  /** Live rows for ids already known to the caller, batched through the shared
   *  `IN (…)` cap rather than a number stated here — see `sqlBinds`.
   *  Missing and soft-deleted ids are simply absent from the result — the
   *  caller is a pass that expects some of its candidates to have moved on. */
  liveRowsForIds(workspaceId: string, ids: readonly string[]): Promise<BlockData[]>

  /** Whether row `id` did not exist at all — not even as a tombstone — when
   *  this transaction began, and the transaction has written it since: true
   *  for a row created here, even if deleted again; false for a pre-existing
   *  row, a restored tombstone included. Synchronous, from the tx's snapshots. */
  createdInThisTx(id: string): boolean

  /** Whether row `id` holds content this transaction wrote: created here, or
   *  its content differs from what it was when the transaction began. Until
   *  DERIVE runs, such a row's `referenceTargetId` and `isFieldForm` do not
   *  describe it. Synchronous, from the tx's snapshots. */
  contentChangedInThisTx(id: string): boolean

  /** Every property FIELD ROW under any of `parentIds`, live and tombstoned
   *  alike, batched through the same shared cap. The union is deliberate: "this owner
   *  already has a field row for this fieldId" and "this owner had one that was
   *  reaped" are the two reasons a pass must leave a cell key alone, and asking
   *  for them separately is two queries per owner to answer one question. */
  propertyFieldRowsForParents(
    workspaceId: string,
    parentIds: readonly string[],
  ): Promise<BlockData[]>

  /** Insert OR fetch the live row at a deterministic id. **No tombstone
   *  resurrection in the primitive** — see §10.4. Throws
   *  `DeterministicIdCrossWorkspaceError` if the existing row is in a
   *  different workspace; throws `DeletedConflictError` if the existing
   *  row is soft-deleted. The shared `createOrRestoreTargetBlock` helper
   *  (§7, §13.1) catches `DeletedConflictError` and runs `tx.restore`.
   *  The insert path uses the same parent preflight as `tx.create`. */
  createOrGet(
    data: NewBlockData & { id: string },
    opts?: TxInsertOpts,
  ): Promise<{ id: string; inserted: boolean }>

  /** Soft-delete: sets `deleted = 1`. Fires the UPDATE trigger; row_events
   *  is emitted with `kind = 'soft-delete'` (see §4.3). */
  delete(id: string): Promise<void>

  /** Un-soft-delete a tombstoned row, optionally with a fresh data-field
   *  patch in the same UPDATE. Throws `BlockNotFoundError` if missing or
   *  `NotDeletedError` if already live. Used by
   *  `createOrRestoreTargetBlock` to recover from `DeletedConflictError`. */
  restore(id: string, patch?: BlockDataPatch, opts?: TxWriteOpts): Promise<void>

  // ──── Data-field updates (non-structural) ────

  /** Update non-structural data fields only (`content` /
   *  `referenceTargetId` / `references` / `properties`). Structural
   *  mutations have their own primitives. The patch type excludes
   *  `parentId`, `orderKey`, `workspaceId`, `deleted`, and metadata fields
   *  at the type level. */
  update(id: string, patch: BlockDataPatch, opts?: TxWriteOpts): Promise<void>

  /** Stamp the LOCAL derived columns — `reference_target_id` and
   *  `is_field_form` — and ONLY those, without advancing `updated_at`.
   *  Both are per-device reflections of `content` and are never
   *  uploaded, so re-deriving them (in `core.deriveReferenceTarget`'s
   *  same-tx amendment) must not mint an upload PATCH; `update(...,
   *  {skipMetadata})` would, because it still bumps `updated_at`. No-op
   *  when both already match. NOT for content-bundled retargets — those
   *  change a synced column and go through `update`. */
  stampReferenceTarget(id: string, targetId: string | null, isFieldForm: boolean): Promise<void>

  /** The `references` this content already implies, for a row core is about to
   *  mint with content it wrote itself — a field row addressing its definition,
   *  a ref value child addressing its target.
   *
   *  Answered by whoever parses content into references in this configuration
   *  (`contentReferencePrefillsFacet`, snapshotted at tx start like every other
   *  registry the tx reads), so that the row can be BORN correct and the parse
   *  never has to write it a second time. `undefined` — including whenever
   *  nothing contributes, which is what References being off looks like — means
   *  create the row without references and leave the content to whatever reads
   *  it afterwards. */
  derivedReferencesFor(content: string): BlockReference[] | undefined

  /** Encode a cell into value rows using the target and alias ownership visible to this write. */
  propertyValueChildContents(schema: AnyPropertySchema, encoded: unknown, workspaceId: string):
    Promise<ProposedValueChild[]>

  // ──── Tree moves (structural) ────

  /** Move a row to a new `(parentId, orderKey)`. For non-null parents the
   *  engine first throws `ParentNotFoundError` /
   *  `ParentWorkspaceMismatchError` when the target parent is invalid, then
   *  runs `isDescendantOf(target.parentId, id)` and throws `CycleError` if
   *  the new parent would be a descendant of `id` — load-bearing because FK
   *  and triggers can't structurally catch cycles. `target.parentId = null`
   *  re-roots the row (workspace root). */
  move(
    id: string,
    target: { parentId: string | null; orderKey: string },
    opts?: TxWriteOpts,
  ): Promise<void>

  // ──── Typed property primitives ────

  /** Resolve a schema through this transaction's row-workspace-bound winner
   * snapshot without writing. Rejects shadowed/ambiguous identity. Callers that
   * must stage several encoded values before one atomic raw update use this;
   * ordinary single-property writes should call `setProperty`. */
  resolvePropertySchema<T>(id: string, schema: PropertySchema<T>): Promise<PropertySchema<T>>

  /** `setProperty`: resolves schema identity, applies `codec.encode`, merges
   *  into the row's `properties` map, and writes through immediately.
   *  The updater overload runs inside this serialized tx after identity is
   *  accepted and receives `undefined` (not `defaultValue`) when absent.
   *  In a child-backed workspace a live owner's field/value children
   *  converge to the value even when the cell already holds it — that only
   *  skips the bag write. Bypassing codecs (raw `properties` writes) goes
   *  through `tx.update`. */
  setProperty<T>(
    id: string,
    schema: PropertySchema<T>,
    value: T,
    opts?: TxWriteOpts,
  ): Promise<void>
  setProperty<T>(
    id: string,
    schema: PropertySchema<T>,
    updater: (current: T | undefined) => T,
    opts?: TxWriteOpts,
  ): Promise<void>

  /** Remove ONE property key — the codec-aware counterpart to `setProperty`
   *  (there is no "set to undefined"). Resolves schema identity and checks
   *  scope exactly like `setProperty`, then drops just that key from the bag:
   *  a TARGETED delete, never a whole-bag replace, so it cannot clobber a
   *  sibling key a peer synced in. In a child-backed workspace it EAGERLY
   *  soft-deletes the field-row subtree for the key in the same tx (symmetric
   *  with setProperty's inline dual-write, recoverable via history — eager
   *  rather than left to the deferred MATERIALIZE pass, whose net-diff would
   *  miss a key set-then-unset in one tx); un-flipped it is a cell-only
   *  removal. No-op when the key is already absent.
   *
   *  In children mode, the schema must resolve to the workspace's durable
   *  definition. An orphan cell can be removed through a targeted bag update
   *  without inventing a definition for it. */
  unsetProperty<T>(id: string, schema: PropertySchema<T>, opts?: TxWriteOpts): Promise<void>

  /** Atomically set and/or unset several properties in ONE bag rewrite. This
   *  is the batch form callers should reach for instead of a whole-bag
   *  `tx.update({properties})`: it applies a DELTA (set these, unset these,
   *  leave the rest alone), so it can't clobber a sibling key a peer synced
   *  in, and it's codec-aware throughout. Build `set` entries with
   *  `propertyValue(schema, value)` for per-entry type-checking. Every schema
   *  is resolved + scope-checked up front (the whole batch fails before any
   *  write on an unresolvable/mis-scoped entry). In a child-backed workspace it
   *  EAGERLY reconciles children in the same tx — creating/updating for sets,
   *  soft-deleting for unsets (unset wins on a key in both) — symmetric with
   *  `setProperty`/`unsetProperty`. A net no-op (bag unchanged) writes no bag
   *  and deletes nothing, but its sets' children still converge.
   *  `set` values are literals, not updater functions — read via `getProperty`
   *  first if you need the current value. */
  setProperties(
    id: string,
    changes: {
      readonly set?: readonly AnyPropertyAssignment[]
      readonly unset?: readonly AnyPropertySchema[]
    },
    opts?: TxWriteOpts,
  ): Promise<void>

  /** `getProperty`: reads SQL/cache and applies `codec.decode`. Returns
   *  the schema's `defaultValue` if the property is absent. */
  getProperty<T>(id: string, schema: PropertySchema<T>): Promise<T>

  /** Resolve a durable fieldId (definition block id) to its WINNING schema
   *  against `workspaceId`'s registry snapshot — the §9 recognition/
   *  projection primitive at tx level. Returns null for shadowed losers,
   *  winners whose codec this device cannot build, orphans, and foreign
   *  workspaces (the first two keep their field rows classifying at read
   *  sites but never project, so machinery that folds values into cells
   *  treats null as "this value exists only in the tree"). */
  resolvePropertyFieldSchema(
    workspaceId: string,
    fieldId: string,
  ): AnyPropertySchema | null

  /** §9 recognition, condition-3 checker: does `fieldId` name a definition
   *  this workspace's registry can resolve — shadow-tolerant (a shadowed
   *  loser COUNTS: its field rows keep classifying; only the name map and
   *  projection exclude it, §6), and so does a winner whose codec this
   *  device cannot build (`isResolvableFieldDefinition`). This is the classification predicate's
   *  fieldId half, exposed so `isPropertyFieldRow` reads the ONE checker
   *  instead of restating the disjunction. (The rename processor and the
   *  deferred migration batch answer the same question from their own
   *  captured resolvers rather than the tx-start one — deliberately, since
   *  those passes must not re-resolve at write time.) Synchronous — bound to
   *  the tx-start registry snapshot. */
  isPropertyFieldDefinition(workspaceId: string, fieldId: string): boolean

  /** The one properties-as-blocks predicate (docs/properties-as-blocks-migration.html §6): is `workspaceId`
   *  flipped to child-backed properties (`workspaces.properties_migration`
   *  at or past 'children' — never an equality test)? It governs the
   *  read/write DIRECTION — the dual-write gate, the projection processors,
   *  the property-rename processor and the cell backfill — NOT whether a row
   *  is recognized as machinery, which is data-keyed. Cached per tx. Reads the local synced `workspaces` row; a missing row/column
   *  reads as un-flipped ('cell'). */
  isPropertyChildBackedWorkspace(workspaceId: string): Promise<boolean>

  /** The workspace's `encryption_mode`, read through THIS transaction's
   *  handle, or null when this device has no local row for it.
   *
   *  On Tx, not read from the Repo, because a caller re-checking the mode
   *  immediately before it mints under a mode-derived namespace has to read it
   *  under the write lock it already holds — and that read cannot be served on
   *  the Repo's handle at all (`Repo.assertBackfillMayWrite` states the rule;
   *  `@/data/localDbVfs` has the mechanism). */
  workspaceEncryptionMode(workspaceId: string): Promise<string | null>

  /** The two database reads behind `Repo.workspaceViewGap` (`ViewGapReads`,
   *  which owns why they go together), served by THIS transaction's handle so
   *  the whole question can be asked under the lock the answer has to hold
   *  for. Pass the transaction to `repo.workspaceViewGap(workspaceId, tx)`
   *  rather than calling these.
   *
   *  Both REFUSE once this transaction has written: they would then be
   *  answering about its own uncommitted rows. Ask before the first write. */
  stagedSyncViewGap(): Promise<string | null>
  workspaceUnappliedCount(workspaceId: string): Promise<number>

  /** Has a synced version of this block that this device has never held been
   *  downloaded and not yet applied? Bookkeeping must not write such a block: an
   *  upload carries a whole column, so a value computed from the superseded row
   *  would replace the newer one on every device. May be asked after this
   *  transaction has written, unlike the two above: its own writes only move on
   *  from versions already held. */
  awaitsSyncedVersion(id: string): Promise<boolean>

  /** The fieldIds `parentId` holds a TOMBSTONED field row for.
   *
   *  The one thing that separates "a cell key was never materialized" from "the
   *  property was DELETED through its children and this device's cell has not
   *  caught up" — the cell backfill's create-only path needs it before it may
   *  treat a key as history. On Tx rather than read alongside the candidate scan
   *  because the answer has to be taken under the same write lock as the
   *  materialization it gates: a tombstone arriving while the batch waits for the
   *  writer would otherwise be missed, and the pass would recreate the property
   *  and upload it.
   *
   *  Deleted rows only, since `childrenOf` already covers the live ones. Ordered
   *  `(order_key, id)`, and whole rows rather than a target set because the
   *  revival path (#787) restores these rather than only counting them: a
   *  restore that minted replacements abandoned the originals, so a property's
   *  row identity did not survive a delete→restore and two devices restoring
   *  the same block minted rival field rows for one definition. */
  tombstonedPropertyFieldRows(workspaceId: string, parentId: string): Promise<BlockData[]>

  /** Tombstoned children of `parentId`, ordered `(order_key, id)` — the
   *  complement of `childrenOf`, which is live-only. Exists for the revival
   *  path: bringing a tombstoned field row back means bringing its value
   *  children back with it, and those are invisible to every live-only read. */
  deletedChildrenOf(parentId: string): Promise<BlockData[]>

  /** For each of `names` that has a LIVE `property-schema` block in this
   *  workspace, the ids of those blocks — read inside the transaction.
   *
   *  Ids rather than a bare name set so a caller can tell the holders apart —
   *  de-duplicate against the row its own projection selected, and name the
   *  others when it has to report a collision.
   *
   *  DO NOT exclude your own deterministic id from this answer when the
   *  question is "who holds this name". That exclusion is only meaningful where
   *  the id is about to be WRITTEN, and as an answer about a NAME it hides the
   *  one holder guaranteed to win: a `systemMint` row is born at `createdAt` 0
   *  and `buildPropertyDefinitionRegistry` sorts ascending, so an unprojected
   *  copy at that id takes the name on the next rebuild while the caller
   *  backfills against whatever its projection picked. Keep "is this id mine to
   *  write through?" as its own question — `classifyOccupant` answers it.
   *
   *  Exists because the property-definition registry is a projector-driven
   *  PROJECTION: a definition applied by sync commits in its own transaction
   *  and is invisible to the registry until the projector ticks. A caller about
   *  to mint a definition cannot ask the registry whether the name is taken —
   *  it would mint a rival, and the loser of the winner machinery strands every
   *  field row bound to its fieldId. Inside the write lock no other writer can
   *  commit, so this answer holds for the rest of the transaction.
   *
   *  A bag with a repeated name key resolves to its LAST occurrence, which is
   *  the one the runtime reads — `readPropertyDefinitionBags` owns that rule
   *  and this goes through it. */
  livePropertyDefinitionNames(
    workspaceId: string,
    names: readonly string[],
  ): Promise<Map<string, string[]>>

  // ──── Composition ────

  /** Compose another mutator. Sub-mutator's writes go through immediately;
   *  the parent's subsequent reads see them via SQL (read-your-own-writes
   *  inside the writeTransaction). No overlay arithmetic. */
  run<Args, R>(mutator: Mutator<Args, R>, args: Args): Promise<R>

  // ──── Within-tx tree primitives ────

  /** Children of `parentId`, ordered `(order_key, id)`, filtered
   *  `deleted = 0`. Reads SQL via the writeTransaction.
   *
   *  Returns EVERY child by default — property field/value rows included.
   *  This is the structural view: the actual tree, no hidden rows, so a
   *  traversal can never silently miss machinery it needs to carry (delete
   *  cascade, copy, merge). The view without recognized property field rows
   *  (docs/properties-as-blocks-migration.html §9) is opt-IN via
   *  `{propertyChildren: 'none'}`; `'non-hidden'` drops only the field rows
   *  whose definition is hidden (see {@link PropertyChildrenView}).
   *  Recognition is data-keyed, not flip-gated, so it prunes in every
   *  workspace: the cell→children backfill mints field rows while the
   *  workspace still reads cells.
   *
   *  Pass `null` to enumerate workspace-root rows (rows with
   *  `parent_id IS NULL`); the result is scoped to a workspace by
   *  one of three sources, in priority order:
   *    1. explicit `workspaceId` argument (use this when the tx
   *       hasn't pinned a workspace yet and you know the right one
   *       from a sibling/parent row you already read);
   *    2. the tx's pinned workspace (`tx.meta.workspaceId`) when set;
   *    3. throws `WorkspaceNotPinnedError` otherwise — returning
   *       cross-workspace rows is never safe for sibling-position
   *       computation.
   *  When `parentId !== null`, `workspaceId` is ignored — the parent
   *  row already constrains the query. */
  childrenOf(
    parentId: string | null,
    workspaceId?: string,
    options?: {propertyChildren?: PropertyChildrenView},
  ): Promise<BlockData[]>

  /** Existence probe: does `parentId` have any child row? Live-only by
   *  default (`SELECT 1 … WHERE parent_id = ? AND deleted = 0 LIMIT 1`,
   *  index-served via the partial `idx_blocks_parent_order`).
   *  `{includeDeleted: true}` also counts tombstoned children — used to
   *  tell a row that ever had children (a real container, even one whose
   *  whole subtree was soft-deleted) apart from a never-populated stub.
   *  NOTE: the `includeDeleted` variant cannot use the partial
   *  (`deleted = 0`) index and falls back to a table scan, so reach for it
   *  only off hot paths. Cheaper than `childrenOf().length` — no row
   *  materialization, no `ORDER BY` sort, and stops at the first match. */
  hasChildren(parentId: string, opts?: {includeDeleted?: boolean}): Promise<boolean>

  /** Nearest live sibling before/after `anchor` in `(order_key, id)`
   *  order. Unlike `childrenOf`, this is a cursor lookup, so insertion
   *  mutators can compute adjacent order keys without loading a large
   *  sibling list. Root-level lookups are scoped by `anchor.workspaceId`
   *  for the same reason `childrenOf(null, workspaceId)` is. */
  adjacentSibling(anchor: SiblingAnchor, direction: SiblingDirection): Promise<BlockData | null>

  /** Parent of `childId`, or null if `childId` has no parent or doesn't
   *  exist. Reads SQL via the writeTransaction. */
  parentOf(childId: string): Promise<BlockData | null>

  /** True when `potentialAncestorId` is an ancestor of `id` (i.e. `id` is
   *  a descendant of `potentialAncestorId`). Walks `parent_id` up from `id`
   *  via the same bounded CTE (`IS_DESCENDANT_OF_SQL`) that backs
   *  `tx.move`'s cycle guard, so — like that guard — it does NOT filter
   *  soft-deleted nodes: a tombstone on the ancestor chain is still a real
   *  structural edge (#183). `id === potentialAncestorId` returns true. */
  isDescendantOf(id: string, potentialAncestorId: string): Promise<boolean>

  /** Look up the live block in `workspaceId` whose `aliases` property
   *  contains the exact `alias` text. Returns null when no such block
   *  exists. Tx-aware version of the kernel `core.aliasLookup` query;
   *  sees this tx's own writes via the writeTransaction.
   *
   *  Reads through the trigger-maintained `block_aliases` side index
   *  (clientSchema.ts) — exact match via `idx_block_aliases_ws_alias`.
   *  V1 enforces `(workspace_id, alias)` uniqueness for local writes
   *  via the `block_aliases_workspace_alias_unique` trigger, so this
   *  lookup typically resolves to a single row; the SQL's
   *  `ORDER BY created_at LIMIT 1` is a defense-in-depth tie-break
   *  for the sync-apply path that can still race-land duplicates
   *  from other clients. */
  aliasLookup(alias: string, workspaceId: string): Promise<BlockData | null>

  /** EVERY live block in `workspaceId` claiming the exact `alias`,
   *  oldest first. Use this instead of `aliasLookup` when the question
   *  is "is this alias claimed?" rather than "which block is named X?".
   *
   *  `aliasLookup`'s `LIMIT 1` tie-break silently hides co-claimants,
   *  and co-claimants are reachable: the uniqueness trigger only fires
   *  for local user txs, so sync-applied rows can land duplicates. A
   *  caller that vetoes on "any claimant that isn't mine" gets the wrong
   *  answer from the single-row form whenever the row it recognizes
   *  happens to be the oldest. Sees this tx's own writes. */
  aliasClaimants(alias: string, workspaceId: string): Promise<BlockData[]>

  /** Every alias `blockId` claims, straight out of the trigger-maintained
   *  index. `[]` for a tombstoned or missing row — a soft delete drops its
   *  entries while leaving the stored property bag alone.
   *
   *  The authoritative answer to "what names does this row hold", and not the
   *  same question as decoding its `alias` property. The trigger indexes
   *  `json_each(properties_json, '$.alias')` filtered to `typeof 'text'`,
   *  which yields values from a bare scalar and from an OBJECT as well as from
   *  an array, and stringifies a nested array. The string-list codec accepts
   *  none of those and throws for the whole bag if any entry is not a string.
   *  Re-deriving those semantics in TypeScript is whack-a-mole, and each shape
   *  missed silently RELEASES a name when the row is deleted. Sees this tx's
   *  own writes. */
  aliasesOf(blockId: string): Promise<string[]>

  /** Does any LIVE block in `workspaceId` reference `targetId` by an edge in
   *  `block_references`? Edges mirror the `references` column — committed, or
   *  written in this tx — and the references parse derives that column
   *  post-commit, so a link written into content or a property in THIS tx has
   *  no edge yet and reads as no referrer.
   *
   *  The in-tx half of a delete-if-unreferenced decision: a probe taken before
   *  the tx is stale by the time the lock is held, because a reference can
   *  commit in between. */
  hasLiveReferrer(targetId: string, workspaceId: string): Promise<boolean>

  // ──── Post-commit scheduling ────

  /** Schedule a follow-up post-commit job. Runs in its own
   *  writeTransaction after this tx commits; does NOT run if the tx
   *  rolls back. Throws `WorkspaceNotPinnedError` if no write has
   *  happened yet in this tx (so `meta.workspaceId` is still null). */
  afterCommit<P extends string>(
    processorName: P,
    args: ScheduledArgsFor<P>,
    options?: { delayMs?: number },
  ): void

  /** Emit a same-tx domain event. Event processors registered for
   *  `name` run later in the same writeTransaction, after the user fn
   *  returns and before commit. Supply a workspace for event-only transactions;
   *  otherwise the event uses the workspace pinned by an earlier write. */
  emitEvent<P extends string>(name: P, payload: SameTxEventPayload<P>, workspaceId?: string): void

  readonly meta: TxMeta
}

export interface RepoTxOptions {
  context?: Readonly<TransactionContext>
  scope: ChangeScope
  description?: string
  /** Permit deliberate writes outside the captured open workspace. The caller
   *  accepts unavailable or stale registry behavior, must verify target write
   *  access, and must account for this option not loading target membership.
   *  This changes only workspace admission: it does not load definitions or
   *  relax property-schema validation, the client's read-only mode, or
   *  single-workspace checks. Intended for controlled background seeding and
   *  repair tooling. */
  allowUnloadedWorkspace?: boolean
  /** Undo-group token (issue #306). Txs sharing a `groupId` merge into
   *  one undo entry at record time and stamp `group_id` into
   *  `tx_context` / `row_events`. Minted by `repo.undoGroup` and
   *  injected by its facade — callers don't set this by hand. */
  groupId?: string
  /** This transaction is the app MEASURING ITSELF, not doing the user's work.
   *
   *  Kept out of `repo.metrics().excludingTelemetry`, so a feature that reports
   *  performance figures does not report its own bookkeeping as load. Set it on
   *  every transaction such a feature issues, including its cleanup passes;
   *  anything left unflagged is counted as the user's work, which is the
   *  direction that under-reports a problem rather than inventing one.
   *
   *  Orthogonal to `scope`: telemetry writes are still gated, still synced,
   *  still non-undoable or not on their own terms. This flag only decides which
   *  side of the metrics they land on.
   *
   *  Covers THIS transaction, not the cascade it may schedule: a post-commit
   *  processor opens its own tx with opts it constructs, and nothing propagates
   *  the flag into it. A feature whose writes trigger writing processors would
   *  see those counted as the user's work. */
  telemetry?: boolean

  /** Skip recording an undo entry for this tx, without changing its scope.
   *
   *  For writes the program makes on the user's behalf while they are doing
   *  something else — a one-shot `WorkspaceBackfill` firing seconds after
   *  workspace open is the motivating case. Such a batch is a document edit in
   *  every other respect (it must stay read-only-gated and seed-guarded, so it
   *  keeps `BlockDefault`), but putting it on the undo stack means a cmd-Z
   *  aimed at the user's own edit silently reverts the whole pass — and with
   *  the pass's completion marker already recorded, permanently.
   *
   *  Prefer a non-undoable SCOPE when the write genuinely is not a document
   *  edit (`UiState`, `UserPrefs`, `Automation`). This flag exists for the case
   *  where the scope must stay `BlockDefault` for gating reasons but the entry
   *  would be a trap. Default false (entries are recorded as usual).
   *
   *  A skipped tx does not clear the redo stack, so a redo can find its rows
   *  moved since and refuse (as after a synced edit) — accepted: it writes
   *  nothing. */
  skipUndo?: boolean
}
