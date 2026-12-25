/**
 * Data-layer facets — the bridge between the kernel + plugin
 * contributions and the `Repo` lifecycle (spec §6, §8).
 */

import { defineFacet, keyedMapFacet } from '@/facets/facet'
import { editTimeSql } from '@/data/blockSchema'
import type { ResolvedPropertySchema } from '@/data/api/propertySchema'
import type {
  AnyMutator,
  AnyPostCommitProcessor,
  AnyPropertySchema,
  AnyPropertySeedDeclaration,
  AnyPropertyEditorOverride,
  AnyQuery,
  AnySameTxProcessor,
  AnyValuePresetCore,
  AnyValuePresetPresentation,
  BlockData,
  BlockReference,
  Dependency,
  WhereValue,
  Tx,
} from '@/data/api'
import {
  combineProjectedPropertyDefinitions,
  type ProjectedPropertyDefinition,
} from '@/data/propertyDefinitionRegistry'
import type {ProjectedTypeDefinition} from '@/data/typeDefinitionRegistry'
import type { AnyDefinitionBlockProjector } from './projectorRuntime.ts'
import { TYPED_BLOCKS_TIMESTAMP_CHANNEL, typedBlocksTimestampKey, type InvalidationRule } from './invalidation.ts'
import type { KernelPageSpec } from './kernelPage.ts'
import type { Repo } from './repo.ts'
import type { BlockSearchFilter } from './searchFilter.ts'

export { isActiveSearchFilter, matchesTypeFilter, type BlockSearchFilter } from './searchFilter.ts'
import {isPropertySeedDeclaration} from './propertySeeds.ts'
import {isTypeSeedDeclaration, type TypeSeedDeclaration} from './typeSeeds.ts'

export interface LocalSchemaDb {
  execute: (sql: string) => Promise<unknown>
  getOptional: <T>(sql: string) => Promise<T | null>
}

export interface LocalSchemaBackfill {
  id: string
  run: (db: LocalSchemaDb) => Promise<void>
}

/** One table a contribution owns that the ANALYZE paths have to reach.
 *
 *  Both pieces, because the two paths need different things and asking for them
 *  separately is what lets them drift apart. `runAnalyzeInstalledTables` wants a
 *  NAME, to `ANALYZE` it. The arming probes want SQL, and a name cannot
 *  be turned into one: measured on the shipped wa-sqlite build against
 *  degenerate stats, every generic name-only shape (`SELECT 1 FROM t`,
 *  `… LIMIT 1`, a covering scan, `WHERE rowid = 0`, `ORDER BY <indexed col>`)
 *  plans to `SCAN`, and a `SCAN` does not arm. */
export interface LocalSchemaAnalyzeTable {
  name: string
  /** An `EXPLAIN QUERY PLAN`-able SELECT that must plan to `SEARCH <name> USING
   *  INDEX`. The predicate has to match a real index — including a partial
   *  index's own `WHERE` — or the probe is silently inert: no error, just a
   *  table that quietly stops being re-analyzed on the drift axis. Reads only,
   *  and param-free ({@link LocalSchemaDb} declares the params-less shape, so a
   *  bound `?` would bind NULL). All of that is pinned by tests over the
   *  resolved set, including that the plan searches the table `name` claims. */
  probe: string
}

export interface LocalSchemaContribution {
  id: string
  /** Every trigger the contribution needs is created here: boot installs these
   *  by their text and drops any trigger it finds in no contribution. An older
   *  build that boots therefore drops a newer one's trigger, so an index a new
   *  trigger feeds needs a new backfill marker key after a rollback. */
  statements?: readonly string[]
  triggerNames?: readonly string[]
  backfills?: readonly LocalSchemaBackfill[]
  /** Tables this contribution owns that core's ANALYZE paths must reach, so
   *  core never has to name a plugin's table. Read through
   *  `resolveAnalyzeTables` (`src/data/localSchema.ts`): the probes arm the
   *  staleness check, the names are what `runAnalyzeInstalledTables` analyzes. */
  analyzeTables?: readonly LocalSchemaAnalyzeTable[]
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isStringArray = (value: unknown): value is readonly string[] =>
  Array.isArray(value) && value.every(item => typeof item === 'string')

const isLocalSchemaAnalyzeTable = (value: unknown): value is LocalSchemaAnalyzeTable =>
  isRecord(value) &&
  typeof value.name === 'string' &&
  typeof value.probe === 'string'

const isLocalSchemaBackfill = (value: unknown): value is LocalSchemaBackfill =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.run === 'function'

const isLocalSchemaContribution = (value: unknown): value is LocalSchemaContribution =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  (value.statements === undefined || isStringArray(value.statements)) &&
  (value.triggerNames === undefined || isStringArray(value.triggerNames)) &&
  (
    value.analyzeTables === undefined ||
    (Array.isArray(value.analyzeTables) && value.analyzeTables.every(isLocalSchemaAnalyzeTable))
  ) &&
  (
    value.backfills === undefined ||
    (Array.isArray(value.backfills) && value.backfills.every(isLocalSchemaBackfill))
  )

/** What `tryClaim` did — and in particular whether THIS call wrote the claim
 *  row, which is the only thing that makes its caller the owner.
 *
 *  `inherited` is the trap. A live claim already named this claimant, so the
 *  call succeeds having written nothing. Claimant ids identify a browser
 *  PROFILE, not a tab, so that claim may belong to another TAB running the
 *  same pass right now — indistinguishable from this device's own claim left
 *  behind by an earlier run. A caller may RUN on an inherited claim (these
 *  passes are idempotent per row, which is what makes the overlap tolerable)
 *  but must never RELEASE one: deleting a live sibling's claim frees a third
 *  device to start the same source-of-truth pass while the sibling writes. */
export type ClaimAttempt = 'minted' | 'inherited' | 'declined'

/** Decides which device runs a migration, and records that it finished — in
 *  SYNCED data, so a repair that uploads happens once per GRAPH.
 *
 *  Every pass on this seam writes source-of-truth rows and uploads them, so N
 *  devices each running it independently is N chances to build a write from a
 *  stale local row and overwrite concurrent edits (`apply_block_patches`
 *  assigns `properties_json` wholesale). A local marker in
 *  `client_schema_state` cannot express "already done for everyone".
 *
 *  ACQUIRE, don't check-then-mark. An `isDone()` read followed by a later
 *  `markDone()` is a race with no winner: two devices opening the graph before
 *  the completion row has propagated both read "not done", both run the
 *  uploading pass, and both record it afterwards. `tryClaim` exists so the
 *  decision and the record are one step, and so an implementer has to confront
 *  the three questions this seam cannot answer for them:
 *
 *   1. how atomic can a claim be over a last-write-wins sync layer? Perfect
 *      mutual exclusion may not be reachable — in which case say so, and rely
 *      on passes being idempotent per row.
 *   2. what happens to a claim whose device crashed mid-run? Without an expiry
 *      or lease, one dead device blocks the migration for the whole graph.
 *   3. is a duplicate run tolerable if 1 fails? For an idempotent repair,
 *      usually yes; the cost is the stale-bag exposure, not corruption. */
export interface BackfillCompletionClaim {
  /** Claim the right to run this pass for this workspace. `declined` means
   *  someone else has it or it is already complete — skip, don't run. The
   *  other two both mean "run", and differ only in whether you may hand the
   *  claim back afterwards; see {@link ClaimAttempt}.
   *
   *  `reclaimCompleted` overrides only the second of those, and only the
   *  `operator` trigger passes it: a human asking for a pass that has already
   *  been recorded as done is asking on purpose, usually because something was
   *  missed or repaired since. Passes on this seam are idempotent per row, so
   *  the redundant run is a scan. Mutual exclusion is NOT overridable — a
   *  claim someone else holds still refuses. */
  tryClaim(
    workspaceId: string,
    backfillId: string,
    opts?: {reclaimCompleted?: boolean},
  ): Promise<ClaimAttempt>
  /** Read the live claim through the writing transaction so a sync drain
   *  cannot replace it between this check and the guarded batch. Never creates,
   *  restores, or reclaims a missing or completed claim. */
  stillOwned(tx: Pick<Tx, 'get'>, workspaceId: string, backfillId: string): Promise<boolean>
  /** The claimed run finished. Record completion where every device sees it. */
  markComplete(workspaceId: string, backfillId: string): Promise<void>
  /** The claimed run aborted without finishing (a transient precondition, a
   *  thrown backfill). Give the claim back, or the pass never runs again — and
   *  a claim taken over a COMPLETED one back to that completion, so a failed
   *  re-run does not erase the record that an earlier run finished. */
  releaseClaim(workspaceId: string, backfillId: string): Promise<void>
}

/** When a backfill is allowed to start.
 *
 *  - `workspace-open`: scheduled automatically, deferred to idle, once per
 *    open. Right for a small repair that any device may safely attempt.
 *  - `operator`: never scheduled automatically. A human runs it, on one
 *    device, deliberately — which is the ONLY thing that makes a
 *    once-per-graph pass actually once. The completion claim RECORDS that
 *    run so other devices skip it; it cannot arbitrate a race, because
 *    exactly-once across N devices over a last-write-wins layer with no
 *    server arbitration is not reachable (see `graphBackfillClaim.ts`).
 *
 *  Required, with no default, for the same reason `completion` was: a pass
 *  that uploads source-of-truth rows and quietly ran itself on every device
 *  is the failure mode this seam exists to prevent, and the wrong answer is
 *  invisible at the call site. */
export type WorkspaceBackfillTrigger = 'workspace-open' | 'operator'

/**
 * A workspace-scoped, one-shot data backfill that runs through `repo.tx` — the
 * synced-table counterpart to a `LocalSchemaContribution.backfill`.
 *
 * A LocalSchema backfill writes via a raw `db.execute`, which leaves
 * `tx_context.source = NULL`: fine for local derived-index tables, but a write
 * to a *synced* table (blocks/workspaces/workspace_members) never fires the
 * upload trigger and silently never syncs — guarded by `syncedTableWriteGuard`.
 * A `WorkspaceBackfill` instead writes through `repo.tx`, so its rows carry
 * `source = 'user'` and actually upload — the server, and every other client,
 * converge.
 *
 * Completion is once per GRAPH, recorded through `BackfillCompletionClaim` —
 * not once per device. Deferred off the workspace-open critical path; see
 * `Repo.scheduleWorkspaceBackfills`.
 */
export interface WorkspaceBackfill {
  /** Stable id; doubles as the per-workspace completion-marker suffix. Change
   *  it to force a re-run on every workspace. */
  readonly id: string
  readonly trigger: WorkspaceBackfillTrigger
  run: (ctx: WorkspaceBackfillContext) => Promise<void>
}

export interface WorkspaceBackfillContext {
  /** Sync activity this run waited for or saw. A scan spanning a change in
   *  this count must revisit its candidates before declaring convergence. */
  readonly syncWaitCount: number
  /** Ask the full view-gap check — downloads in flight included — and throw
   *  why the view is incomplete. An `operator` pass waits for it to clear; a
   *  `workspace-open` pass is refused at once. An `operator` batch checks only
   *  rows already on this device, so a pass that re-reads from the top asks
   *  here first. It does not wait for this device's own upload queue: until
   *  their checkpoint arrives, queued uploads read as settled, and the sweep
   *  that sees them land counts it through `syncWaitCount`. */
  awaitCaughtUp: () => Promise<void>
  /** The single workspace this run is scoped to. Every read and write MUST be
   *  filtered to it — a backfill never touches another workspace (that was the
   *  cross-workspace cold-start hazard the original raw backfill had). */
  readonly workspaceId: string
  /** Raw read against the local DB — use to find candidate rows. */
  getAll: <T>(sql: string, params?: readonly unknown[]) => Promise<T[]>
  /** Run a writing transaction. Routes through `repo.tx`, so writes carry
   *  source='user' and upload (the whole point — a raw write would not).
   *
   *  Scope and undo-recording are fixed by the runner and deliberately not
   *  parameters. The scope stays `BlockDefault` — a backfill amends ordinary
   *  document properties, so it must keep the read-only gate and the
   *  seed-definition guard, which both key off it — but the undo entry is
   *  suppressed (`skipUndo`): the pass runs unattended seconds after workspace
   *  open, so on the undo stack it means a cmd-Z aimed at the user's own edit
   *  reverts the whole pass, permanently (the completion marker is already
   *  recorded by then). */
  tx: <R>(
    fn: (tx: Tx) => Promise<R>,
    opts: {description?: string},
  ) => Promise<R>
  /** Resolve a property NAME to its winning schema for this workspace.
   *
   *  On the context rather than on `Tx` because the pass this seam exists for
   *  reads cell KEYS, which are names, while `Tx` resolves by fieldId. Bound
   *  to this run's workspace for the same reason every other member is: a
   *  backfill must not be able to reach another workspace's registry.
   *
   *  `undefined` for a name no definition claims. That is not an error and
   *  must not abort the pass — an unregistered key is data property migration
   *  deliberately leaves in the cell (`pnpm agent audit-properties` reports
   *  the set). */
  resolveNameSchema: (name: string) => ResolvedPropertySchema<unknown> | undefined
}

const isWorkspaceBackfill = (value: unknown): value is WorkspaceBackfill =>
  isRecord(value) && typeof value.id === 'string' && typeof value.run === 'function' &&
  (value.trigger === 'workspace-open' || value.trigger === 'operator')

const isInvalidationRule = (value: unknown): value is InvalidationRule =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  (
    value.collectFromSnapshots === undefined ||
    typeof value.collectFromSnapshots === 'function'
  )

const isDefinitionBlockProjector = (value: unknown): value is AnyDefinitionBlockProjector =>
  isRecord(value) &&
  typeof value.id === 'string' &&
  typeof value.metaType === 'string' &&
  typeof value.sourceId === 'string' &&
  typeof value.project === 'function' &&
  typeof value.keyOf === 'function' &&
  isRecord(value.targetFacet) &&
  typeof (value.targetFacet as { id?: unknown }).id === 'string'

/** Key the registry by `Mutator.name`; duplicates log a warning and
 *  last-wins (per §6 convention). Mutators with heterogeneous
 *  Args/Result types share the registry slot via `AnyMutator` (variance
 *  escape); call-site dispatch (`repo.mutate.X`, `tx.run(m, args)`)
 *  recovers precise types via the `MutatorRegistry` augmentation. */
export const mutatorsFacet = keyedMapFacet<AnyMutator>('data.mutators', m => m.name)

export const queriesFacet = keyedMapFacet<AnyQuery>('data.queries', q => q.name)

type QueryableFieldDependency = (workspaceId: string) => Dependency

/** A trusted plugin SQL expression over one block. Return SQL NULL for a missing or malformed value. */
export interface QueryableField {
  name: string
  /** Parentheses group expressions. Plugins already have full SQL access through queriesFacet. */
  value: (alias: string) => {sql: string; params: readonly unknown[]}
  encode: (operand: unknown) => WhereValue
  /** A positive predicate on this field may bound an ancestor walk. */
  bounding?: boolean
  dependencies: readonly [QueryableFieldDependency, ...QueryableFieldDependency[]]
}

const isQueryableField = (value: unknown): value is QueryableField =>
  isRecord(value) && typeof value.name === 'string' && !!value.name.trim() &&
  typeof value.value === 'function' && typeof value.encode === 'function' &&
  (value.bounding === undefined || typeof value.bounding === 'boolean') &&
  Array.isArray(value.dependencies) && value.dependencies.length > 0 &&
  [...value.dependencies].every(dependency => typeof dependency === 'function')

const queryableFieldsByName = keyedMapFacet<QueryableField>('data.queryable-fields', field => field.name)

export const queryableFieldsFacet = defineFacet({
  id: queryableFieldsByName.id,
  empty: queryableFieldsByName.empty,
  validate: isQueryableField,
  // Runtime buckets reach the combiner without the static contribution check.
  combine: (fields, context) => queryableFieldsByName.combine(fields.filter(isQueryableField), context),
})

const timestampOperand = (field: string, operand: unknown): number => {
  if (typeof operand === 'number' && Number.isFinite(operand)) return operand
  if (operand instanceof Date && Number.isFinite(operand.getTime())) return operand.getTime()
  if (typeof operand === 'string') {
    if (/^\d{4}-\d{2}-\d{2}$/.test(operand)) {
      throw new TypeError(`Date-only timestamp operand for ${field}: supply an instant`)
    }
    const date = new Date(operand)
    // Date normalizes some invalid dates. Require the original spelling to round-trip.
    if (Number.isFinite(date.getTime()) && date.toISOString() === operand) return date.getTime()
  }
  throw new TypeError(`Expected a timestamp operand for ${field}`)
}

// Timestamp-only filters follow workspace liveness; edit-time filters also wake on user edits in that workspace.
const timestampField = (name: 'created' | 'updated', column: (alias: string) => string): QueryableField => ({
  name,
  value: alias => ({sql: column(alias), params: []}),
  encode: operand => timestampOperand(name, operand),
  dependencies: [workspaceId => ({kind: 'plugin', channel: TYPED_BLOCKS_TIMESTAMP_CHANNEL, key: typedBlocksTimestampKey(workspaceId, name)})],
})

export const KERNEL_QUERYABLE_FIELDS: readonly QueryableField[] = [
  timestampField('created', alias => `${alias}.created_at`),
  timestampField('updated', editTimeSql),
]

/** Code-owned property definitions. The declaration object is also the typed
 * PropertyHandle returned by seedProperty. This is deliberately a list facet,
 * not a last-wins map: duplicate seed identities are an authoring error the
 * materializer must observe and reject before any write. */
export const definitionSeedsFacet = defineFacet<
  AnyPropertySeedDeclaration,
  readonly AnyPropertySeedDeclaration[]
>({
  id: 'data.definition-seeds',
  validate: isPropertySeedDeclaration,
})

/** Block-built property definitions keyed by durable field id: parsed
 * metadata with optional locally-buildable behavior, or the marker for a
 * `property-schema` block whose metadata does not parse. */
export const projectedPropertyDefinitionsFacet = defineFacet<
  ProjectedPropertyDefinition,
  ReadonlyMap<string, ProjectedPropertyDefinition>
>({
  id: 'data.projected-property-definitions',
  combine: combineProjectedPropertyDefinitions,
  empty: () => new Map(),
})

/** Block-built type definitions keyed by durable block id — the type-side
 * twin of `projectedPropertyDefinitionsFacet`. The `userTypesProjector`
 * publishes one `ProjectedTypeDefinition` (codec-less identity/display metadata
 * + resolved `block-type:properties` schemas) per `'block-type'` block; the
 * facet bridge derives the merged, §9-resolved `repo.types` from this bucket +
 * `typeSeedsFacet` via `buildTypeDefinitionRegistry`. Keyed by block id (not the
 * `block-type:type-id` claim) so the declaration-authoritative registry — not a
 * last-wins facet fold — decides membership ids. */
export const projectedTypeDefinitionsFacet = keyedMapFacet<ProjectedTypeDefinition>(
  'data.projected-type-definitions',
  definition => definition.metadata.blockId,
)

/** Code-owned block-type definitions. The declaration object is also the
 * `TypeContribution` returned by `seedType`. A list facet (not a last-wins map)
 * for the same reason as `definitionSeedsFacet`: a duplicate seed id/key is an
 * authoring error the materializer must observe and reject before any write. */
export const typeSeedsFacet = defineFacet<
  TypeSeedDeclaration,
  readonly TypeSeedDeclaration[]
>({
  id: 'data.type-seeds',
  validate: isTypeSeedDeclaration,
})

export const propertyEditorOverridesFacet = keyedMapFacet<AnyPropertyEditorOverride>('data.property-editor-overrides', c => c.seedKey)

/** Data-only codec factories available to projectors and headless surfaces. */
export const valuePresetCoresFacet = keyedMapFacet<AnyValuePresetCore>('data.value-preset-cores', p => p.id)

/** React presentation contributions, joined live to cores by id. */
export const valuePresetPresentationsFacet = keyedMapFacet<AnyValuePresetPresentation>('data.value-preset-presentations', p => p.id)

export const postCommitProcessorsFacet = keyedMapFacet<AnyPostCommitProcessor>('data.postCommitProcessors', p => p.name)

// Sibling to `postCommitProcessorsFacet`. Same-tx processors run
// inside the user's writeTransaction; the commit pipeline iterates
// this facet's snapshot between `fn` returning and the
// `command_events` insert. See `src/data/api/sameTxProcessor.ts`.
//
// Two facets (rather than one with a mode discriminator) because the
// two processor types have genuinely different `ctx` shapes (same-tx
// gets a live `Tx`; post-commit gets `db + repo`) and different
// pipeline placement — keeping them separate makes "where does this
// run" a typed reference rather than a string match, and forces a
// deliberate refactor on the rare cases that need to flip modes.
export const sameTxProcessorsFacet = keyedMapFacet<AnySameTxProcessor>('data.sameTxProcessors', p => p.name)

export const localSchemaFacet = defineFacet<LocalSchemaContribution, readonly LocalSchemaContribution[]>({
  id: 'data.localSchema',
  validate: isLocalSchemaContribution,
})

export const workspaceBackfillsFacet = defineFacet<WorkspaceBackfill, readonly WorkspaceBackfill[]>({
  id: 'data.workspaceBackfills',
  validate: isWorkspaceBackfill,
})

/**
 * What a block's WHOLE content already says about its `references`, for rows
 * core mints with content it authored itself.
 *
 * Core owns the column — `core.normalizeReferences` canonicalizes every write
 * of it — but not the reading of content that fills it: that is the References
 * plugin's parser, and the parser is behind a `systemToggle`. So a contributor
 * here is answering one question only, "what would YOUR parse of this content
 * produce", and the contract is agreement with that parse: a prefill the parser
 * would not reproduce is a reference it retracts on the next write, which costs
 * the write, the upload and the retraction this exists to avoid. `undefined` —
 * the safe answer, and the right one for anything needing an alias lookup or a
 * seat probe — leaves the content to the parser.
 *
 * Declared in core so core can fill the column at `tx.create` instead of paying
 * a second write per row, and contributed from the plugin so it lives beside
 * the parse it predicts and leaves with it when References is off.
 */
export interface ContentReferencePrefill {
  id: string
  derive: (content: string) => BlockReference[] | undefined
}

const isContentReferencePrefill = (value: unknown): value is ContentReferencePrefill =>
  isRecord(value) && typeof value.id === 'string' && typeof value.derive === 'function'

export const contentReferencePrefillsFacet = defineFacet<
  ContentReferencePrefill, readonly ContentReferencePrefill[]
>({
  id: 'data.contentReferencePrefills',
  validate: isContentReferencePrefill,
})

/** First contributor with an answer wins; no contributor means no prefill, and
 *  every row is left to whatever parses content in that configuration. */
export const contentReferencePrefillFor = (
  prefills: readonly ContentReferencePrefill[],
) => (content: string): BlockReference[] | undefined => {
  for (const prefill of prefills) {
    const derived = prefill.derive(content)
    if (derived !== undefined) return derived
  }
  return undefined
}

/**
 * Re-derives the whole `references` column of the named blocks with the
 * References plugin's parse, so the column has one writer rule. Core's
 * ref-typed property backfill (`Repo.reprojectRefTypedProperties`) only finds
 * rows whose stored column lacks a property projection and hands them here;
 * writing the column itself would give it a second rule that the parse, which
 * watches `references`, rewrites in a transaction of its own. No contributor
 * (References off) means the backfill does not run. First contributor wins.
 */
export interface ReferencesRederive {
  id: string
  rederive: (request: {
    repo: Repo
    workspaceId: string
    blockIds: readonly string[]
    /** The registry the caller decided against; the parse derives with it. */
    propertySchemas: ReadonlyMap<string, AnyPropertySchema>
  }) => Promise<void>
}

const isReferencesRederive = (value: unknown): value is ReferencesRederive =>
  isRecord(value) && typeof value.id === 'string' && typeof value.rederive === 'function'

export const referencesRederiveFacet = defineFacet<ReferencesRederive, readonly ReferencesRederive[]>({
  id: 'data.referencesRederive',
  validate: isReferencesRederive,
})

/**
 * An owner-installed kernel page. The shared spec defines its deterministic
 * identity, bootstrap creation and UI deletion refusal. Register lazy pages too:
 * protection follows the owner even before the page's first use.
 *
 * Eager pages are created by `Repo.ensureSystemPages` before landing/first-run
 * seeds, so wiki-links to reserved aliases find the canonical page instead of
 * auto-creating a rival. Lazy pages are created only at their point of use.
 *
 * Bootstrap logs and skips a failed eager page so the workspace can still open.
 * Consumers should get-or-create at point of use to retry a failed bootstrap.
 */
export interface SystemPage {
  readonly spec: KernelPageSpec
  readonly eager: boolean
}

const isSystemPage = (value: unknown): value is SystemPage =>
  isRecord(value) && isRecord(value.spec) &&
  typeof value.spec.namespace === 'string' && typeof value.spec.alias === 'string' &&
  (value.spec.markerType === null || typeof value.spec.markerType === 'string') &&
  typeof value.eager === 'boolean'

export const systemPagesFacet = defineFacet<SystemPage, readonly SystemPage[]>({
  id: 'data.systemPages',
  validate: isSystemPage,
})

/** The property holding the value a block of this type stands for — a daily
 *  note's day. A ref to such a block is compared through it (queries, filters,
 *  sort) AND read as it (the agent views' `refs[].value`), so contribute only a
 *  property that IS the block's value, never a mere sort key. Contributed by the
 *  target type's plugin, so user-defined references get it without per-property
 *  registration. Lookup is by target type, with the last contribution winning on
 *  collision. Writes do not read it: accepting a calendar expression for a day
 *  ref is the agent runtime's own rule. */
export interface RefTargetValueProperty {
  readonly targetType: string
  /** Name of a registered `PropertySchema` on the target block type. */
  readonly property: string
}

export const refTargetValuePropertiesFacet = keyedMapFacet<RefTargetValueProperty>('data.refTargetValueProperties', d => d.targetType)

export const invalidationRulesFacet = defineFacet<InvalidationRule, readonly InvalidationRule[]>({
  id: 'data.invalidationRules',
  validate: isInvalidationRule,
})

/** Registry of definition-block projectors — the "data-defined
 *  contributions over facets" pattern (issue #90). Each contribution
 *  watches blocks of a meta-type and mirrors them into a target
 *  facet's `'user-data'` bucket; `ProjectorRuntime` drives the shared
 *  lifecycle. List-valued (started in `dependsOn` order), not keyed,
 *  since nothing looks a projector up by id through the facet — the
 *  driver enumerates them. */
export const definitionBlockProjectorFacet = defineFacet<
  AnyDefinitionBlockProjector,
  readonly AnyDefinitionBlockProjector[]
>({
  id: 'data.definitionBlockProjectors',
  validate: isDefinitionBlockProjector,
})

/** One block-search hit contributed by a `searchSourcesFacet` source.
 *
 *  `score` is on the SAME scale core uses for its own text relevance —
 *  `blockSearchTextScore` + `blockSearchRecencyBoost` in
 *  `src/utils/linkTargetAutocomplete.ts` (roughly 0-300, plus a small
 *  recency bonus) — because the merge point ranks candidates from every
 *  source together by `score` desc with no per-source normalization. A
 *  source with a fundamentally different relevance model (e.g. cosine
 *  similarity from a vector index) should map its confidence onto this
 *  same rough magnitude so its hits interleave sensibly with core's
 *  instead of always sorting to the top or the bottom. Pre-scoring (vs.
 *  returning raw fields for a shared scorer to rank) is the deliberate
 *  choice here: it lets a source own a relevance signal core's text
 *  scorer can't compute (e.g. embedding distance) while still letting
 *  core's own contribution be a thin wrapper — see
 *  `coreContentSearchSource`, which just tags `searchByContent` rows
 *  with the pre-existing text score. */
export interface SearchSourceCandidate {
  readonly block: BlockData
  readonly score: number
}

export interface SearchSourceArgs {
  readonly workspaceId: string
  readonly query: string
  /** Desired result count AFTER merge + rank across all sources. A
   *  source may over-fetch internally for its own reranking headroom
   *  (core's does — see `coreContentSearchSource`) but shouldn't return
   *  drastically more than this, since every candidate it returns
   *  participates in the cross-source sort at the merge point. */
  readonly limit: number
  readonly recentBlockIds?: ReadonlyArray<string>
  /** Applied by the source itself when it declares `supportsFilter`;
   *  otherwise see that flag. */
  readonly filter?: BlockSearchFilter
}

/** A pluggable block-search backend. `search` is called alongside every
 *  other contributed source at the shared merge point
 *  (`searchBlocksAcrossSources`, `src/utils/linkTargetAutocomplete.ts`) —
 *  one call per source per search, its candidates merged with everyone
 *  else's, ranked by `score` desc, and deduped by block id: the
 *  surviving score is the MAX across duplicates, but the surviving
 *  `block` payload is whichever duplicate's `userUpdatedAt` is newest,
 *  so a stale index copy can't shadow live data just because it scored
 *  higher.
 *
 *  Which duplicate's `block` payload survives is decided by
 *  `freshestCandidatePayload` (`src/utils/linkTargetAutocomplete.ts`) — see
 *  its doc for the rule and why it must see the whole group.
 *
 *  A source that throws is logged and dropped so it can't take
 *  down another source's results — UNLESS every contributed source
 *  throws, in which case the merge point rethrows the first error
 *  rather than resolving to an empty result. */
export interface SearchSourceContribution {
  readonly id: string
  /** Applies `SearchSourceArgs.filter` in its own query, before its limit.
   *  For a source without it the merge point drops candidates the filter's
   *  type clauses exclude, and the source sits out a filter with `underId`.
   *  Its share of a filtered result is therefore best effort (it limits
   *  before the filter) — kept over sitting it out, so contributed sources
   *  still take part in the agent's default, extension-excluding search. */
  readonly supportsFilter?: boolean
  search: (repo: Repo, args: SearchSourceArgs) => Promise<readonly SearchSourceCandidate[]>
}

export const searchSourcesFacet = keyedMapFacet<SearchSourceContribution>('data.searchSources', s => s.id)

/** What the merge point observed about one source on one search.
 *
 *  `'ok'` matters as much as the failures: without it a health surface
 *  latches on the first transient error and never clears. */
export interface SearchSourceOutcome {
  readonly sourceId: string
  readonly kind: 'ok' | 'threw' | 'malformed-candidate'
  /** Present on `'threw'` — whatever the source rejected with. */
  readonly error?: unknown
  /** Present on `'malformed-candidate'` — one line naming what was wrong,
   *  suitable for showing a plugin author. */
  readonly detail?: string
}

/** Every active source's outcome for ONE search, reported together.
 *
 *  A whole-set report rather than per-source events, because a consumer's
 *  state is the SET, not a running accumulation of individual signals. Two
 *  things fall out of that which a stream cannot express: a source that has
 *  left the runtime is simply absent from the next report (it can never emit
 *  an `'ok'` to retract an earlier failure, so a stream would name a dead
 *  source forever), and `generation` orders the reports, so an older search
 *  settling after a newer one cannot overwrite fresher state. A consumer
 *  replaces its state from `outcomes` and ignores any report whose
 *  `generation` is not the highest it has seen. */
export interface SearchSourceHealthReport {
  /** Monotonic per merge-point call, within one runtime. */
  readonly generation: number
  readonly outcomes: readonly SearchSourceOutcome[]
}

/** An observer of search-source health, called by `searchBlocksAcrossSources`
 *  once every search.
 *
 *  This exists because the interesting failure is INVISIBLE: when one source
 *  throws and another succeeds, search quietly returns fewer results and the
 *  user is told nothing (only a total failure reaches them, via the rethrow).
 *  Core cannot surface that itself — an indicator is a plugin concern and core
 *  may not depend on the plugin layer — so core emits and whoever cares
 *  listens. `report` MUST NOT throw and MUST be cheap: it runs on every
 *  keystroke's search. The merge point isolates throws anyway, so a broken
 *  reporter degrades itself rather than search. */
export interface SearchSourceHealthReporter {
  readonly id: string
  report: (report: SearchSourceHealthReport) => void
}

export const searchSourceHealthFacet = keyedMapFacet<SearchSourceHealthReporter>(
  'data.searchSourceHealthReporters',
  r => r.id,
)
