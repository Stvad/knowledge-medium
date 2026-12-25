import React from 'react'
import ReactDOM from 'react-dom'
import type { Repo, WorkspaceRematerialization } from '@/data/repo'
import type { Block } from '@/data/block'
import { listRejectedUploads, retryRejectedUpload } from '@/data/rejectedUploads'
import { ChangeScope, type BlockData, type BlockReference, type SubtreeRow } from '@/data/api'
import { aliasesProp, blockTypeTypeIdProp, extensionDescriptionProp, extensionNameProp, getBlockTypes, seedKeyProp, topLevelBlockIdProp } from '@/data/properties.js'
import { BLOCK_TYPE_TYPE, EXTENSION_TYPE, PAGE_TYPE } from '@/data/blockTypes'
import { BACKLINKS_FOR_BLOCK_QUERY, type BacklinksFilter } from '@/plugins/backlinks/query.js'
import { resolveBacklinksFilter, type BacklinksFilterSpec } from '@/plugins/backlinks/resolveFilter.js'
import {
  GROUPED_BACKLINKS_FOR_BLOCK_QUERY,
  type GroupedBacklinksResult,
} from '@/plugins/grouped-backlinks/query.js'
import {
  resolveGroupedBacklinksConfig,
  type GroupedBacklinksGroupingSpec,
} from '@/plugins/grouped-backlinks/resolveConfig.js'
import type { GroupedBacklinksConfig } from '@/plugins/grouped-backlinks/config.js'
import { parseRelativeDate } from '@/utils/relativeDate.js'
import { searchBlocksAcrossSources } from '@/utils/linkTargetAutocomplete.js'
import { formatRoamDate } from '@/utils/dailyPage.js'
import { dailyNoteBlockId } from '@/plugins/daily-notes/dailyNotes.js'
import { assertCanonicalBlockId } from '@/data/blockId.js'
import { getLocalWorkspace } from '@/data/workspaces.js'
import { dataModelGuide } from './dataModelGuide.ts'
import { runHealthCommand } from './healthCommand.ts'
import { resolveBlockRef, runViewCommand } from './agentViews/index.ts'
import { boundSqlRows, limitedSelectSql, MAX_SQL_ROWS } from './agentViews/sqlRows.ts'
import { watchEventsRegistry } from './watchEvents.ts'
import { agentTxOptions, runAgentMutator } from './agentWrites.ts'
import { resolveAgentDayProperties } from './dayPropertyInputs.ts'
import { markDanglingReplyLinks, refuseDanglingBlockRefs } from './blockRefTargets.ts'
import { getAssetResolver } from '@/plugins/attachments/assetResolver.js'
import { captureMediaFromFiles } from '@/plugins/attachments/assetUpload.js'
import { CHOOSE_CONTRIBUTOR_MESSAGE } from '@/plugins/contributors/processor.js'
import { addMedia } from './addMedia.ts'
import { readMedia } from './readMedia.ts'
import { blockIdField, blockPositionField, resolveAgentTarget, resolveBlockId } from './targets.ts'
import { buildCommentsView, runAddComment } from './commentsCommands.ts'
import { THREAD_IDS_FOR_BLOCK_QUERY } from '@/plugins/annotations/queries.js'
import { appendMarkdown, contentEcho, createPage, editBlock, parseAgentMarkdown, renderAppendView } from './writeCommands.ts'
import { blockHistory, recentChanges } from './changeHistory.ts'
import { keyAtEnd, keyBetween } from '@/data/orderKey.js'
import { deleteSubtreeInTx } from '@/data/subtreeDelete.js'
import { syncedWriteTarget } from '@/data/syncedTableWriteGuard.js'
import type { ParsedBlock } from '@/utils/markdownParser.js'
import { createChild, deleteBlock, move, restoreBlock } from '@/data/mutators.js'
import {
  actionsFacet,
  appEffectsFacet,
  appMountsFacet,
  blockRenderersFacet,
} from '@/extensions/core.js'
import { readRuntimeActions } from '@/extensions/runtimeActions.js'
import { invokeAction } from '@/shortcuts/actionDispatch.js'
import type { BaseShortcutDependencies } from '@/shortcuts/types.js'
import { refreshAppRuntime } from '@/facets/runtimeEvents.js'
import { dynamicExtensionsExtension, isExtensionContribution } from '@/extensions/dynamicExtensions.js'
import { resolveAppRuntime } from '@/facets/resolveAppRuntime.js'
import { combineFacetContributions, type FacetContribution } from '@/facets/facet.js'
import { applyToggle, isEnabled, type Overrides } from '@/facets/togglable.js'
import { userExtensionToggle } from '@/extensions/extensionToggles.js'
import {
  approveExtension,
  createCompileCache,
  ExtensionTranspileError,
  hashExtensionSource,
  lookupApproval,
  readApproval,
  revokeExtensionApproval,
} from '@/extensions/compileExtensionModule.js'
import { findExtensionBlock, type ExtensionLookupResult } from '@/extensions/extensionLookup.js'
import { normalizeExtensionSource } from '@/extensions/normalizeExtensionSource.js'
import {
  definitionSeedsFacet,
  queriesFacet,
  sameTxProcessorsFacet,
  projectedTypeDefinitionsFacet,
  typeSeedsFacet,
  valuePresetCoresFacet,
} from '@/data/facets.js'
import { resolveSeedsByName } from '@/data/propertyDefinitionRegistry.js'
import {
  buildTypeDefinitionRegistry,
  harvestNestedPropertySeeds,
} from '@/data/typeDefinitionRegistry.js'
import type { AnyValuePresetCore } from '@/data/api'
import { v4 as uuidv4 } from 'uuid'
import { lintExtensionSource } from './extensionLint.ts'
import {
  findPresetIdentityConflicts,
  presetIdentityRefusal,
  type PresetIdentityConflict,
  type PresetIdentityScan,
  type PresetRegistryAfter,
} from './presetIdentity.ts'
import { auditExtensionData, writeWarnings, type GrainWarning } from './grainAudit.ts'
import { auditPropertyRegistration, type PropertyRegistrationAudit } from './propertyRegistrationAudit.ts'
import { getPluginPrefsBlock, readPluginPref, userPageBlockId } from '@/data/stateBlocks.js'
import {
  extensionsOverridesProp,
  extensionsPrefsType,
} from '@/plugins/extensions-settings/config.js'
import {
  describeFacets,
  describeRuntime,
  describeRuntimeSummary,
  pingRuntime,
} from './describeRuntime.ts'
import type {KnownAgentCommand} from '@knowledge-medium/agent-cli/protocol'
import {isReadOnlyAgentCommand, namedWorkspaceId} from '@knowledge-medium/agent-cli/protocol'
import {assertContributor, createContributor, listContributors} from '@/plugins/contributors/profiles'
import {contributorAttributionProcessor} from '@/plugins/contributors/processor'
import {viewWorkspace} from './agentViews/shared'
import {
  PROPERTY_CELL_BACKFILL_ID,
  takeLastPropertyCellBackfillRun,
} from '@/data/internals/propertyCellBackfill'
import {readIsChildBackedWorkspace} from '@/data/workspaceSchema'
import type {
  AgentMedia,
  AgentRuntimeBridgeOptions,
  AgentRuntimeContext,
  BlockPosition,
  CreateBlockInput,
  ReconcileMarkdownSubtreeInput,
  ReconcileMarkdownSubtreeResult,
  DeleteBlockInput,
  DeleteBlockResult,
  AuditExtensionResult,
  ExtensionVerificationResult,
  InstallExtensionInput,
  InstallExtensionResult,
  MoveBlockInput,
  MoveBlockPosition,
  RestoreBlockInput,
  RunBackfillResult,
  RematerializeWorkspaceInput,
  SetExtensionEnabledInput,
  SetExtensionEnabledResult,
  SqlMode,
  UninstallExtensionInput,
  UninstallExtensionResult,
  UpdateBlockInput,
} from './protocol.ts'
import type { BlockProperties } from '@/types.js'

const agentExtensionsParentAlias = 'Agent-installed extensions'

const isString = (value: unknown): value is string =>
  typeof value === 'string'

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every(isString)

const optionalStringArray = (value: unknown): string[] | undefined =>
  isStringArray(value) ? value : undefined

const isBlockPosition = (value: unknown): value is BlockPosition =>
  value === undefined ||
  value === 'first' ||
  value === 'last' ||
  typeof value === 'number'

const isSqlMode = (value: unknown): value is SqlMode =>
  value === 'all' ||
  value === 'get' ||
  value === 'optional' ||
  value === 'execute'

const requireString = (value: unknown, fieldName: string) => {
  if (!isString(value)) {
    throw new Error(`${fieldName} must be a string`)
  }
  return value
}

const getParams = (value: unknown): unknown[] => {
  if (value === undefined) return []
  if (!Array.isArray(value)) {
    throw new Error('params must be an array')
  }
  return value
}

const getPosition = (value: unknown): BlockPosition | undefined => {
  if (!isBlockPosition(value)) {
    throw new Error('position must be "first", "last", or a number')
  }
  return value
}

/** The verb's target block id as it acts on it (see `blockIdField`). */
const commandBlockId = (
  repo: Repo,
  command: {blockId?: unknown; id?: unknown; exactIds?: unknown},
  verb: string,
): Promise<string> =>
  blockIdField(repo, requireString(command.blockId ?? command.id, 'blockId'), verb, command.exactIds === true)

const getMoveBlockPosition = (value: unknown): MoveBlockPosition => {
  if (!isRecord(value)) {
    throw new Error('position must be an object with kind first|last|before|after')
  }
  if (value.kind === 'first' || value.kind === 'last') {
    return {kind: value.kind}
  }
  if (value.kind === 'before' || value.kind === 'after') {
    return {kind: value.kind, siblingId: requireString(value.siblingId, 'position.siblingId')}
  }
  throw new Error('position.kind must be one of: first, last, before, after')
}

const getBlockDataInput = (command: KnownAgentCommand): Partial<BlockData> => {
  const data = isRecord(command.data)
    ? structuredClone(command.data) as Partial<BlockData>
    : {}

  if (command.content !== undefined) {
    data.content = requireString(command.content, 'content')
  }

  if (command.properties !== undefined) {
    if (!isRecord(command.properties)) {
      throw new Error('properties must be an object')
    }
    data.properties = structuredClone(command.properties) as BlockProperties
  }

  return data
}

/** Guard for the bridge's raw `sql` verb (any mode — `execute` is the common
 *  shape, but `all`/`get`/`optional` reach the same `repo.db` connection and
 *  could carry a write statement too). A raw write to a synced table
 *  (`blocks`, `workspaces`, `workspace_members`) bypasses `repo.tx`: it
 *  leaves `tx_context.source = NULL` so the upload trigger never fires (the
 *  write is local-only — see `syncedTableWriteGuard.ts`), AND it skips the
 *  kernel's post-commit derivations (block_types, reference normalization,
 *  property projection), desyncing derived state. `allowSyncedWrite` is the
 *  explicit, one-call opt-out for a deliberate surgical fix. */
const assertSyncedTableWriteAllowed = (sql: string, allowSyncedWrite: boolean): void => {
  if (allowSyncedWrite) return
  // Scans the whole statement text — CTE prefixes, later statements, and
  // trigger bodies included (see syncedTableWriteGuard.ts).
  const target = syncedWriteTarget(sql)
  if (target === null) return
  throw new Error(
    `sql: refusing to write to synced table "${target}" via raw SQL — this bypasses ` +
      'repo.tx, so the write leaves tx_context.source = NULL (never uploads to the ' +
      'server or other clients) and skips the kernel derivations (block_types, ' +
      'reference normalization, property projection), desyncing derived state. Use ' +
      'create-block / update-block (which go through repo.tx) for a normal ' +
      'write. For a deliberate surgical fix, pass --allow-synced-write on the CLI ' +
      '(or {allowSyncedWrite: true} on the command body) to override this check.',
  )
}

// Deliberate raw maintenance bypasses Repo processors, including contributor selection and attribution.
const runSql = async (
  repo: Repo,
  sql: string,
  params: unknown[] = [],
  mode: SqlMode = 'all',
  allowSyncedWrite = false,
) => {
  assertSyncedTableWriteAllowed(sql, allowSyncedWrite)
  if (mode === 'get') return repo.db.get(sql, params)
  if (mode === 'optional') return repo.db.getOptional(sql, params)
  if (mode === 'execute') return repo.db.execute(sql, params)
  return repo.db.getAll(sql, params)
}

const serializeVerificationError = (blockId: string, error: Error) => ({
  blockId,
  name: error.name,
  message: error.message,
})

/** One extension's contributions, resolved on their own.
 *
 *  This EXECUTES the candidate's top-level module code and its extension
 *  factory, which is the only way to see what it registers — so it runs behind
 *  the two conditions install already licenses, and no others: the caller
 *  asked (`--verify`), or this install makes the source live here, meaning the
 *  block passes BOTH loader gates (approved on this device and enabled by
 *  intent) and the install is about to re-pin it to this very source. A block
 *  that fails either gate stores source that nothing executes (#67), and
 *  evaluating it to inspect it would be the one thing those gates exist to
 *  prevent. `installRuntimeExtension` owns that decision; everything here
 *  assumes it has been made.
 *
 *  `liveOverrides` is the device's real enable-intent map, not an empty one:
 *  the block itself is forced on (it is what we came to resolve), but a
 *  boundary NESTED inside its tree — a `userToggle` the extension declares for
 *  part of itself — must be evaluated exactly as the app will evaluate it.
 *  Resolving those against an empty map prunes any that is off by default and
 *  on by override, so the preset check would see none of the cores beneath it
 *  and the app-wide rebuild would then register them unrefused.
 *
 *  `block` is the row the source WOULD produce: on an update the stored row
 *  with its new content, on a first install a row that does not exist yet.
 *  Only `id`, `content` and `workspaceId` are read here. */
const resolveExtensionInIsolation = async (
  repo: Repo,
  block: BlockData,
  liveOverrides: Overrides,
): Promise<{
  runtime: Awaited<ReturnType<typeof resolveAppRuntime>>
  errors: ExtensionVerificationResult['errors']
  /** Can this source be PINNED? False only when it did not transpile, in which
   *  case `approveExtension` leaves the previous pin — and the code it already
   *  runs — in place, so the install changes nothing about what is registered.
   *  Anything that transpiled still pins and still takes effect at the next
   *  reload, however it then failed. */
  pinnable: boolean
}> => {
  const errors: ExtensionVerificationResult['errors'] = []
  let pinnable = true
  const overrides = new Map([...liveOverrides, [block.id, true]])
  const singleBlockRepo = {
    query: {
      findExtensionBlocks: () => ({
        load: async () => [block],
      }),
    },
  } as unknown as Repo

  // Use resolveAppRuntime (not the bare resolveFacetRuntime) so the
  // verification's action / facet lists match what production sees:
  // resolveAppRuntime recurses into FacetContribution.enables, and the
  // bare resolver does not. An extension whose contributions hang off
  // an `enables` chain would otherwise verify against a smaller
  // contribution surface than the running app would expose.
  const verificationRuntime = await resolveAppRuntime(
    dynamicExtensionsExtension({
      repo: singleBlockRepo,
      workspaceId: block.workspaceId,
      safeMode: false,
      overrides,
      // Verification compiles the brand-new LIVE source in isolation to
      // inspect its contributions before any device-local approval exists,
      // so it bypasses the approval gate (#67). This does NOT run the
      // block in the app — it's a throwaway resolution for the bridge.
      verifyLiveSource: true,
      // Throwaway in-memory cache so verifying live (un-approved) source
      // never shares the process-wide cache with the user-facing loader.
      cache: createCompileCache(),
      errorReporter: (reportedBlockId, error) => {
        if (error instanceof ExtensionTranspileError) pinnable = false
        errors.push(serializeVerificationError(reportedBlockId, error))
      },
    }),
    {
      overrides,
      context: {
        repo,
        workspaceId: repo.activeWorkspaceId,
        // NORMAL mode, even when the app is in safe mode. The dynamic loader
        // above is already told `safeMode: false` so it compiles at all, and a
        // function-valued extension reads `ctx.safeMode` itself: handing it the
        // app's value lets it omit the very contribution this resolution exists
        // to see, while leaving safe mode later registers it unrefused.
        safeMode: false,
        generation: 'agent-runtime-install-verify',
      },
    },
  )

  return {runtime: verificationRuntime, errors, pinnable}
}

/** The app's own contribution list for `facetId`, with this block's entries
 *  REPLACED IN PLACE by the candidate's.
 *
 *  Both halves matter and neither is re-derived by the caller: the folds this
 *  feeds sort by `precedence` and break ties by POSITION, so a candidate read
 *  in isolation — or appended at the end — can name itself the winner over a
 *  live contribution that would actually outrank it. Splicing at the first of
 *  this block's entries is where a reload puts them back.
 *
 *  With no anchor — a first install, or a block contributing nothing to this
 *  facet today — the candidate goes wherever this facet's resolution makes it
 *  WIN a same-precedence tie: last for a last-wins fold, first for a
 *  first-wins one. That is an APPROXIMATION of its place in
 *  `findExtensionBlocks` order and a deliberate one, but the direction is not
 *  arbitrary: winning means the scan reads the CANDIDATE's value as the
 *  after-state, so the error it can make is a spurious refusal (with
 *  `--allow-preset-change` to hand) and never a missed one. Placing it where
 *  it loses would make the scan compare the incumbent against itself and let a
 *  real re-typing through. Reconstructing the true position would mean
 *  asserting that block order and resolver order agree, which nothing here can
 *  pin — so `unanchored` must be set from how the CALLER resolves this facet,
 *  not from what reads naturally. */
const mergeCandidateInto = (
  facetId: string,
  context: AgentRuntimeContext,
  resolution: Awaited<ReturnType<typeof resolveExtensionInIsolation>>,
  blockId: string,
  unanchored: 'wins-last' | 'wins-first',
  onReplaced?: (contribution: FacetContribution<unknown>) => void,
): FacetContribution<unknown>[] => {
  const candidate = resolution.runtime.contributionsById(facetId)
  const merged: FacetContribution<unknown>[] = []
  let spliced = false
  for (const contribution of context.runtime.contributionsById(facetId)) {
    if (!isExtensionContribution(contribution.source, blockId)) {
      merged.push(contribution)
      continue
    }
    onReplaced?.(contribution)
    if (!spliced) {
      merged.push(...candidate)
      spliced = true
    }
  }
  if (!spliced) {
    if (unanchored === 'wins-first') merged.unshift(...candidate)
    else merged.push(...candidate)
  }
  return merged
}

/** The effective value-preset registry this install would produce, for the
 *  preset ids it touches.
 *
 *  Every id is resolved from the MERGED contribution list (see
 *  {@link mergeCandidateInto}) and folded by the facet, so the core recorded is
 *  the one that would actually end up registered: an extension contributing two
 *  cores under one id has a loser that never reaches `repo.valuePresetCores`
 *  and must not raise a conflict that cannot happen.
 *
 *  The second half is the direction a scan of the candidate cannot see: ids
 *  this block contributes TODAY that the new source drops. Nothing is declared
 *  for them, and the id still changes codec — to the last contribution from any
 *  other source, or to nothing at all. That is the same re-typing from
 *  underneath, so it is put into the map explicitly. */
const presetRegistryAfter = (
  context: AgentRuntimeContext,
  resolution: Awaited<ReturnType<typeof resolveExtensionInIsolation>>,
  blockId: string,
  workspaceId: string,
): PresetRegistryAfter => {
  // An unpinnable source changes nothing: the previous pin keeps running, so
  // there is no after to diff. Every OTHER failure still pins and still takes
  // effect, and the resolution ran the same code the reload will — so what it
  // produced is what will be registered, absences included.
  if (!resolution.pinnable) return new Map()

  const claimedToday = new Set<string>()
  const merged = mergeCandidateInto(
    valuePresetCoresFacet.id, context, resolution, blockId, 'wins-last',
    // An id this block claims TODAY that the fold no longer holds at all stops
    // resolving. An absent key cannot say that — it reads the same as an id
    // nobody ever claimed — so it is collected on the pass that already visits
    // exactly those contributions, and recorded explicitly below.
    replaced => claimedToday.add((replaced.value as AnyValuePresetCore).id))
  const folded = combineFacetContributions(valuePresetCoresFacet, merged, {})

  // The seeds the workspace would resolve after this install, assembled the
  // way `facetBridge` assembles them and resolved by the registry's own
  // owner-of-a-name rule. Re-deriving any part of this is what made three
  // rounds of this check wrong: the harvest step is how a property seed
  // declared INLINE in a type seed reaches the registry at all, and the
  // first-wins collision rule is the opposite of the `Map.set` last-wins a
  // local assembly gets for free.
  const explicitSeeds = combineFacetContributions(definitionSeedsFacet,
    mergeCandidateInto(definitionSeedsFacet.id, context, resolution, blockId, 'wins-first'), {})
  const typeSeeds = combineFacetContributions(typeSeedsFacet,
    mergeCandidateInto(typeSeedsFacet.id, context, resolution, blockId, 'wins-first'), {})
  const harvested = harvestNestedPropertySeeds(
    buildTypeDefinitionRegistry({
      workspaceId,
      projectedDefinitions: context.runtime.read(projectedTypeDefinitionsFacet),
      seeds: typeSeeds,
    }),
    explicitSeeds,
  )
  // Keyed by the property NAME, which is what cells are stored under — see
  // `SeedConfigPair`. A seed's `seedKey` is independent of its name and can be
  // re-keyed without moving any data.
  const seedConfigsByPreset = new Map<string, Map<string, unknown>>()
  for (const seed of resolveSeedsByName([...explicitSeeds, ...harvested]).values()) {
    const configs = seedConfigsByPreset.get(seed.presetId) ?? new Map<string, unknown>()
    configs.set(seed.name, seed.encodedConfig)
    seedConfigsByPreset.set(seed.presetId, configs)
  }

  // Seed-declared ids are deliberately NOT unioned in here. For one to matter
  // it must already resolve to a core, and every such id is either in `folded`
  // or added below; the ids a union would add are exactly the ones the fold
  // cannot see, where "no core registers this id" would be a false refusal
  // against a core that is still there (#1054).
  const presetIds = new Set([...folded.keys(), ...claimedToday])
  return new Map([...presetIds].map(presetId => [presetId, {
    core: folded.get(presetId),
    seedConfigs: seedConfigsByPreset.get(presetId) ?? new Map<string, unknown>(),
  }]))
}

const describeVerification = (
  resolution: Awaited<ReturnType<typeof resolveExtensionInIsolation>>,
  block: BlockData,
): ExtensionVerificationResult => {
  const {runtime: verificationRuntime, errors} = resolution
  const blockId = block.id
  const renderersContribs = verificationRuntime.contributionsById(blockRenderersFacet.id)
  const appMountsContribs = verificationRuntime.contributionsById(appMountsFacet.id)
  const appEffectsContribs = verificationRuntime.contributionsById(appEffectsFacet.id)

  const filterToExtension = <T extends {source?: unknown, value: unknown}>(contribs: readonly T[]): T[] =>
    contribs.filter(c => isExtensionContribution(c.source, blockId))

  const extensionRenderers = filterToExtension(renderersContribs)
  const extensionAppMounts = filterToExtension(appMountsContribs)
  const extensionAppEffects = filterToExtension(appEffectsContribs)

  const idOf = (value: unknown): string | undefined =>
    typeof value === 'object' && value !== null && typeof (value as {id?: unknown}).id === 'string'
      ? (value as {id: string}).id
      : undefined

  const warnings = lintExtensionSource(block.content ?? '')

  return {
    ok: errors.length === 0,
    errors,
    actions: verificationRuntime.read(actionsFacet).map(action => ({
      id: action.id,
      description: action.description,
      context: action.context,
    })),
    facets: describeFacets(verificationRuntime).map(facet => ({
      id: facet.id,
      contributionCount: facet.contributionCount,
    })),
    contributions: {
      renderers: extensionRenderers.map(c => idOf(c.value)).filter((id): id is string => Boolean(id)),
      appMounts: extensionAppMounts.map(c => idOf(c.value)).filter((id): id is string => Boolean(id)),
      appEffects: extensionAppEffects.map(c => idOf(c.value)).filter((id): id is string => Boolean(id)),
    },
    ...(warnings.length > 0 ? {warnings} : {}),
  }
}

/** The device's synced enable-intent map — what the app resolves every
 *  extension toggle through. `null` when prefs could not be read at all.
 *
 *  Null rather than an empty map because the two callers must answer it
 *  differently: "which toggles are on" has a sane default for a status REPORT
 *  (absent intent reads as disabled, which is what a user-installed extension
 *  is), and none for a data-safety CHECK — an empty map there prunes every
 *  boundary that is off by default and on by override, hiding exactly the
 *  contributions the check exists to see. */
const readExtensionOverrides = async (
  repo: Repo,
  workspaceId: string,
): Promise<Overrides | null> => {
  try {
    // This device's own intent, not `preferencesRootId`: the loader and
    // `setExtensionEnabled` both use the acting user's page.
    // A copy: with nothing stored this is the schema's shared default.
    return new Map(await readPluginPref(repo, userPageBlockId(workspaceId, repo.user.id), extensionsPrefsType, extensionsOverridesProp))
  } catch {
    return null
  }
}

/** What an install does to the code running on THIS device.
 *
 *  - `live` — both loader gates pass here and the install re-pins, so the
 *    candidate's preset cores replace the ones registered right now. The case
 *    the preset check exists for.
 *  - `dormant` — the install stores source nothing will run: a block this
 *    device never approved, one disabled by intent, a first install, or safe
 *    mode. No preset of its can re-type a value.
 *  - `unreadable` — a gate's own store could not be read, so which of the two
 *    this is cannot be known.
 *
 *  Three-valued because every gate is a store that can FAIL TO READ, and a
 *  failed read is not a "no". Collapsing one into `dormant` skips the check
 *  and keeps the re-pin, which is how a lost refusal becomes a re-typing at
 *  the next boot — the two must move together, so they read one answer.
 *
 *  `repin` is that pairing made literal: the install pins this device's
 *  approval to the new source ONLY on the `live` arm, the one arm where the
 *  candidate was executed and its presets compared. Every `dormant` arm
 *  declines, which is what makes "nothing this install does takes effect
 *  here" true rather than a claim the re-pin quietly contradicts. It costs
 *  the update flow nothing: `enable-extension` approves the source its caller
 *  names, so install-then-enable still ships an update, while the settings-UI
 *  enable — which keeps an existing pin — now reports `update-available`
 *  instead of silently adopting source nothing compared (narrowing #1046). */
type InstallLiveness =
  | {kind: 'live'; overrides: Overrides}
  | {kind: 'dormant'; overrides: Overrides}
  | {kind: 'unreadable'; why: string}

const resolveInstallLiveness = async (
  repo: Repo,
  workspaceId: string,
  existing: BlockData | null,
  safeMode: boolean,
  verify: boolean,
): Promise<InstallLiveness> => {
  // A block this device has never seen is not running here, and no value is
  // stored under a core it has never registered — so neither gate can make it
  // `live`, and an unreadable one must not refuse: a fresh graph with a
  // malformed prefs row still installs. The map is still READ, because
  // `--verify` resolves the candidate behind these toggles and an empty stand-in
  // prunes every contribution behind one that is off by default and on by
  // override.
  if (existing === null) {
    // Read only for `--verify`, whose isolated resolution needs the real
    // toggles; a plain install has no use for the answer.
    return {
      kind: 'dormant',
      overrides: verify ? await readExtensionOverrides(repo, workspaceId) ?? new Map() : new Map(),
    }
  }

  // `lookupApproval`, not `readApproval`: the latter reports a transient store
  // failure as "no approval", which here would skip the check on an extension
  // that IS approved and running. Its own docblock sends callers whose
  // fallback re-pins live source to this one.
  const approval = await lookupApproval(existing.id)
  if (approval.status === 'unreadable') {
    return {kind: 'unreadable', why: 'this device\'s extension approval record could not be read'}
  }
  // Each gate is read only where its answer can change what happens. Without
  // approval this install can neither run the source nor pin it, so the
  // override map decides nothing and an unreadable one must not refuse —
  // `--verify` is the exception, since the report it asks for resolves the
  // candidate behind these very toggles.
  if (approval.status !== 'approved' && !verify) {
    return {kind: 'dormant', overrides: new Map()}
  }

  const overrides = await readExtensionOverrides(repo, workspaceId)
  // An empty map is not a safe stand-in for an unread one: it prunes every
  // boundary that is off by default and on by override, hiding exactly the
  // contributions the check exists to see.
  if (overrides === null) {
    return {kind: 'unreadable', why: 'this device\'s extension overrides could not be read'}
  }

  // Safe mode registers NO dynamic-extension contribution at all, whatever the
  // override state, so the live registry holds none of the cores this install
  // would replace and every id would read as unregistered — an all-clear that
  // means only that nothing is loaded.
  if (safeMode) return {kind: 'dormant', overrides}

  return approval.status === 'approved' && isEnabled(userExtensionToggle(existing), overrides)
    ? {kind: 'live', overrides}
    : {kind: 'dormant', overrides}
}

/** Will this extension actually run on this device, and if not, why not?
 *
 *  Two independent gates gate every extension: a SYNCED enabled intent, and
 *  a DEVICE-LOCAL approval pinned to the source's hash. Installing new source
 *  invalidates the second one, so an update to an enabled extension used to
 *  land silently dead — the block updated, nothing ran, and writes that
 *  depended on its schemas went through raw. Reporting both gates (and
 *  re-pinning below) is what makes that visible instead of mysterious. */
const readRunState = async (
  repo: Repo,
  workspaceId: string,
  block: BlockData,
): Promise<{approved: boolean; enabled: boolean; running: boolean}> => {
  const approval = await readApproval(block.id).catch(() => null)
  const approved = Boolean(approval) && (await hashExtensionSource(block.content ?? '')) === approval?.sourceHash
  const enabled = isEnabled(
    userExtensionToggle(block),
    // Prefs unavailable → intent reads as absent, which for a user-installed
    // extension means disabled. A status report may default; see the note on
    // `readExtensionOverrides` for why the preset check may not.
    await readExtensionOverrides(repo, workspaceId) ?? new Map<string, boolean>(),
  )
  return {approved, enabled, running: approved && enabled}
}

/** What to do about an extension that isn't running, in one line. */
const runStateHint = (
  state: {approved: boolean; enabled: boolean; running: boolean},
  handle: string,
  sourceHash: string,
): string | undefined => {
  if (state.running) return undefined
  const command = `pnpm agent enable-extension ${handle} --hash ${sourceHash}`
  return state.enabled && !state.approved
    ? `Enabled, but this device hasn't approved the current source — it is NOT running here: ${command}`
    : `Not running yet — enable it on this device: ${command}`
}

/** The type ids an installed extension has actually SEEDED, read from the
 *  definition blocks rather than by compiling the source. Two reasons: it
 *  works for an extension that isn't running, and it reflects the schemas
 *  the stored data was written against — which is what an audit is about.
 *  Extension-owned seed keys are `<blockId>/type/<key>` (see
 *  `dynamicExtensionSeeds.ts`). */
const seededTypeIds = async (
  repo: Repo,
  workspaceId: string,
  extensionBlockId: string,
): Promise<string[]> => {
  const rows = await repo.db.getAll<{typeId: string | null}>(
    `SELECT json_extract(b.properties_json, '$."${blockTypeTypeIdProp.name}"') AS typeId
     FROM blocks b JOIN block_types t ON t.block_id = b.id
     WHERE t.type = ? AND b.workspace_id = ? AND b.deleted = 0
       AND json_extract(b.properties_json, '$."${seedKeyProp.name}"') LIKE ?`,
    [BLOCK_TYPE_TYPE, workspaceId, `${encodeURIComponent(extensionBlockId)}/type/%`],
  )
  return rows.map(row => row.typeId).filter((id): id is string => typeof id === 'string' && id.length > 0)
}

/** Audit the data an installed extension has written: does it match the
 *  grain the app rewards? The source lint (install-time) can only read
 *  declarations; this reads values, so it can tell a live block id parked in
 *  a string property from an external id that merely looks like one. */
const auditRuntimeExtension = async (
  repo: Repo,
  input: {id?: string; label?: string},
): Promise<AuditExtensionResult> => {
  const workspaceId = resolveWorkspaceId(repo)
  if (!input.id?.trim() && !input.label?.trim()) {
    throw new Error('audit-extension requires `id` or `label`')
  }
  const found = await findExtensionBlock(repo, workspaceId, input)
  if (!found) {
    throw new Error(`No installed extension matches "${input.id ?? input.label}"`)
  }

  const typeIds = await seededTypeIds(repo, workspaceId, found.block.id)
  const audit = await auditExtensionData(repo, workspaceId, typeIds)
  const runState = await readRunState(repo, workspaceId, found.block)

  return {
    id: found.block.id,
    label: found.label,
    ...runState,
    ...audit,
    lint: lintExtensionSource(found.block.content ?? ''),
  }
}

/** Workspace-wide counterpart to `audit-extension`'s `unknown-property`
 *  rule: every key in the data, not just the ones on one extension's types. */
const auditRuntimeProperties = async (
  repo: Repo,
  input: {workspaceId?: string},
): Promise<PropertyRegistrationAudit> => {
  return auditPropertyRegistration(
    repo,
    assertedWorkspaceOverride(input.workspaceId) ?? resolveWorkspaceId(repo),
  )
}

/** Run one `operator`-triggered workspace backfill — the properties
 *  cell → children migration and anything later on that seam.
 *
 *  This is the whole operator surface for a pass that is deliberately NOT
 *  scheduled: exactly-once across a fleet is not reachable over a
 *  last-write-wins sync layer, so it is reached by a person running it in one
 *  place while the others receive the rows. The outcome is returned rather
 *  than logged so the caller can tell whether it ran, was already done, or
 *  refused — and whether it dropped the workspace's undo history. */
const runRuntimeBackfill = async (
  repo: Repo,
  input: {backfillId: string; workspaceId?: string},
): Promise<RunBackfillResult> => {
  // Same rule as `audit-properties`: `--workspace "$UNSET"` must fail rather
  // than fall back to the active workspace. It matters more here — this one
  // WRITES, and a migration run against a graph the operator did not name is
  // not something a retry undoes.
  if (input.workspaceId !== undefined && input.workspaceId.trim() === '') {
    throw new Error(
      'run-backfill: --workspace was given an empty value. It asserts which workspace ' +
      'the pass writes to, so an empty expansion must fail rather than fall back to ' +
      'the active one. Pass a real workspace id, or omit the option entirely.',
    )
  }
  const workspaceId = input.workspaceId?.trim() || resolveWorkspaceId(repo)
  // Refused HERE, before the runner. A backfill for a non-active workspace
  // aborts on its own per-transaction check — but only AFTER `tryClaim` has
  // already written: it ensures a Migrations page and creates a claim row, so
  // a mistyped assertion leaves two blocks in a graph the operator never meant
  // to touch and reports nothing more alarming than "already done".
  if (workspaceId !== repo.activeWorkspaceId) {
    throw new Error(
      `run-backfill: --workspace ${workspaceId} is not the active workspace ` +
      `(${repo.activeWorkspaceId ?? 'none'}). The pass writes to the workspace this ` +
      'client has open, so the option is an assertion, not a target — open that ' +
      'workspace and re-run.',
    )
  }
  // The properties migration is flip-THEN-backfill, and only the palette entry
  // does both. Run through this generic verb on an un-flipped workspace it would
  // do the old order — build machinery nothing recognizes or maintains, then
  // report success — which is precisely the window flip-first exists to delete.
  // Refused rather than routed: `run-backfill <id>` is generic over backfill ids
  // and has no business owning one pass's runbook.
  if (input.backfillId === PROPERTY_CELL_BACKFILL_ID
      && !await readIsChildBackedWorkspace(repo.db, workspaceId)) {
    throw new Error(
      `run-backfill: ${PROPERTY_CELL_BACKFILL_ID} needs the workspace switched to ` +
      'property blocks first, and this verb only runs the backfill half. Use the ' +
      '"Migrate properties to child blocks" command in the palette, which does both ' +
      'in the right order; this verb then fills in any stragglers.',
    )
  }
  const result = await repo.runWorkspaceBackfillNow(workspaceId, input.backfillId)
  // Only an outcome where the pass was actually ENTERED can wear its run
  // detail — 'ran', or 'failed' (a throw partway still ran, and its partial
  // counts are the most useful thing to hand the operator). Every other
  // outcome never called the pass, so a `lastRun` left over from an earlier
  // invocation must not decorate this response. Allow-listing the outcomes
  // that ran (rather than deny-listing the ones that didn't) fails closed if
  // the outcome union gains or renames a member.
  const passWasEntered = result.outcome === 'ran' || result.outcome === 'failed'
  return {
    backfillId: input.backfillId,
    workspaceId,
    ...result,
    // The seam hands back nothing (an unattended pass has no one to tell), so
    // the detail an operator acts on is collected from the pass itself — only
    // when THIS request is the one that ran it, or a `not-found` for some other
    // id would come back wearing the last migration's counts.
    ...(passWasEntered && input.backfillId === PROPERTY_CELL_BACKFILL_ID
      ? takeLastPropertyCellBackfillRun(workspaceId) ?? {}
      : {}),
  }
}

/** Re-run the drain over a workspace's downloaded-but-unapplied rows.
 *
 *  The operator answer to `workspaceViewGap`'s durable arm — rows this device
 *  downloaded, could not apply, and consumed the queue entry for, which nothing
 *  re-delivers on its own. A DERIVATION pass over local state (see
 *  `Repo.rematerializeWorkspace`): no uploads, no claim, no undo-stack clearing,
 *  safe to re-run. */
const rematerializeRuntimeWorkspace = async (
  repo: Repo,
  input: RematerializeWorkspaceInput,
): Promise<WorkspaceRematerialization> => {
  const scope = input.scope ?? 'unapplied'
  if (scope !== 'all' && scope !== 'unapplied') {
    throw new Error(`rematerialize-workspace: --scope must be "unapplied" or "all", got "${scope}"`)
  }
  // Same rule as `run-backfill`: `--workspace "$UNSET"` must fail rather than
  // fall back to the active workspace, and for the same reason — the option is
  // an assertion about which graph is being touched.
  const workspaceId = assertedWorkspaceOverride(input.workspaceId) ?? resolveWorkspaceId(repo)
  // The pass rebuilds THIS client's view of the workspace it has open. Its key
  // state and its block cache are the active workspace's, so pointing it
  // elsewhere would rewrite rows for a workspace nobody opened — the one thing
  // workspace-scoped maintenance is not allowed to do.
  //
  // Checked ONCE, unlike `assertBackfillMayWrite`, which re-takes the same
  // question inside every writing transaction of a pass of the same duration.
  // Accepted, not overlooked: a user who navigates away mid-pass leaves it
  // writing `blocks` for a workspace they no longer have open, but
  // `getMaterializability` is keyed on each ROW's workspace_id rather than the
  // active one, so the write is still correct — the cost is wasted work and
  // cache growth, and the WK-paste path has had the same shape all along.
  if (workspaceId !== repo.activeWorkspaceId) {
    throw new Error(
      `rematerialize-workspace: --workspace ${workspaceId} is not the active workspace ` +
      `(${repo.activeWorkspaceId ?? 'none'}). The pass rebuilds the view of the workspace ` +
      'this client has open, so the option is an assertion, not a target — open that ' +
      'workspace and re-run.',
    )
  }
  return repo.rematerializeWorkspace(workspaceId, {scope})
}

const mapPosition = (
  position: BlockPosition | undefined,
): {kind: 'first'} | {kind: 'last'} | undefined => {
  if (position === undefined || position === 'last') return {kind: 'last'}
  if (position === 'first' || position === 0) return {kind: 'first'}
  return {kind: 'last'}
}

/** Attach data-model warnings about what this write just stored. They ride
 *  ALONGSIDE the block's own fields and are never persisted, so a consumer
 *  reading `.id` / `.properties` is unaffected while the agent still sees
 *  that (say) it parked a block id in a schema-less property. Reports only
 *  the keys THIS write supplied, so an update doesn't re-warn about
 *  everything already on the block. */
const withGrainWarnings = async (
  repo: Repo,
  block: BlockData | null,
  written: Readonly<Record<string, unknown>> | undefined,
): Promise<BlockData | (BlockData & {agentWarnings: GrainWarning[]}) | null> => {
  if (!block) return block
  const warnings = await writeWarnings(repo, written)
  return warnings.length > 0 ? {...block, agentWarnings: warnings} : block
}

/** Install scans must stay on the workspace whose definitions and runtime
 *  were captured together; otherwise the preset comparison can pin a source
 *  against a different workspace's registry. */
const assertInstallScanWorkspace = (repo: Repo, workspaceId: string): void => {
  if (workspaceId === repo.activeWorkspaceId) return
  throw new Error(
    `install-extension: scan workspace ${workspaceId} is not the active one `
    + `(${repo.activeWorkspaceId ?? 'none'}). The preset scan needs that workspace's runtime. `
    + 'Open the target workspace and retry the install.',
  )
}

const createRuntimeBlock = async (
  repo: Repo,
  input: CreateBlockInput = {},
): Promise<BlockData | null> => {
  const content = input.content ?? (input.data?.content as string | undefined) ?? ''
  const properties = input.properties ?? (input.data?.properties as Record<string, unknown> | undefined)
  const explicitId = input.data?.id as string | undefined
  // Caller-supplied ids must be canonical UUIDs (issue #456): a non-UUID id
  // from an agent/CLI caller can render ambiguously in the outline (control
  // characters, bidi reordering, homoglyphs) in a way no render-time filter
  // alone can fully rule out.
  //
  // NOT the enforcement point — `tx.create` is (see @/data/blockId), and it
  // would reject this id a few frames later regardless. This check is here
  // for the MESSAGE: it names the command an agent actually typed, before any
  // write, instead of surfacing a `tx.create:` rejection from three layers
  // down mid-transaction. Deleting it loses that; it does not open the hole.
  if (explicitId !== undefined) assertCanonicalBlockId(explicitId, 'createBlock')
  // Before the parent: a [[page]] parent is created when missing, and would
  // stay behind if the create then failed on a taken id. `tx.create` still
  // refuses it, should one be taken meanwhile.
  if (explicitId !== undefined && await repo.db.getOptional('SELECT 1 AS one FROM blocks WHERE id = ?', [explicitId])) {
    throw new Error(`create-block: block ${explicitId} already exists — nothing was created.`)
  }
  await refuseDanglingBlockRefs(repo, 'create-block', [content])
  const references = input.data?.references as BlockReference[] | undefined

  if (input.parentId !== undefined) {
    const parentRef = input.parentId
    // A [[page]] / date parent is created when missing; one undo entry for both.
    const id = await repo.undoGroup(async repo => {
      const workspaceId = repo.activeWorkspaceId
      const parent = await resolveAgentTarget(repo, parentRef, 'create-block')
      return repo.tx(async tx => tx.run(createChild, createChild.argsSchema.parse({
        parentId: parent.id,
        content,
        properties: workspaceId ? await resolveAgentDayProperties(repo, tx, workspaceId, properties) : properties,
        references,
        position: mapPosition(input.position),
        id: explicitId,
      })), agentTxOptions('create-block'))
    })
    return withGrainWarnings(repo, await repo.load(id), properties)
  }

  const workspaceId = (input.data?.workspaceId as string | undefined) ?? repo.activeWorkspaceId
  if (!workspaceId) {
    throw new Error('createBlock with no parentId requires an active workspace')
  }
  const id = explicitId ?? crypto.randomUUID()
  await repo.tx(async tx => {
    await tx.create({
      id,
      workspaceId,
      parentId: null,
      orderKey: (input.data?.orderKey as string | undefined) ?? 'a0',
      content,
      properties: await resolveAgentDayProperties(repo, tx, workspaceId, properties),
      references,
    })
  }, agentTxOptions('create-block'))
  return withGrainWarnings(repo, await repo.load(id), properties)
}

/** App-owned property that tags every block of a reconciled subtree with
 *  its caller-supplied `key`. The reconcile identifies "this subtree" by
 *  this tag, so it never touches user content interleaved under the same
 *  parent, and successive reconciles of the same key converge in place. */
const SUBTREE_KEY_PROP = 'agent:subtreeKey'

/** Reconcile the keyed block subtree under `parentId` to match `markdown`,
 *  in ONE transaction (atomic — never a partial tree). The markdown is
 *  parsed with the app's own paste parser (`parseMarkdownToBlocks`) so the
 *  split matches "paste as markdown" exactly; `shape:'block'` keeps it one
 *  block. Every block is tagged `SUBTREE_KEY_PROP=key` plus `properties`
 *  (the daemon passes `agent:reply`, which flags dangling links inline).
 *
 *  Idempotent by `key`: the tagged blocks are made to carry the parsed
 *  tree's content/parentage by a positional (pre-order) reconcile — update
 *  the block at each position, re-parent it if its parent drifted, create
 *  new tail nodes (contiguous with the reply's existing nodes — see
 *  `keyForNext`), and (only on `final`) delete trailing tagged blocks
 *  with no parsed counterpart. So re-sending the same markdown is a no-op
 *  and a growing markdown (a live stream) just extends the tail — no
 *  duplication, safe to retry. This unifies "stream the reply" and "split
 *  the reply": streaming is repeated reconciles with the growing text; the
 *  terminal write is the last reconcile.
 *
 *  BOUNDARY: a matched block keeps its own order key, so the reply's nodes
 *  stay in correct RELATIVE order but aren't forcibly made ADJACENT. If the
 *  user deliberately drops a block BETWEEN two already-placed reply nodes
 *  mid-stream, it stays there (the reply reads split around it) rather than
 *  being evicted — respecting the user's edit over strict contiguity. The
 *  common case (a block added AFTER the reply) keeps the reply contiguous. */
const reconcileMarkdownSubtree = async (
  repo: Repo,
  input: ReconcileMarkdownSubtreeInput,
): Promise<ReconcileMarkdownSubtreeResult> => {
  const {parentId, key, properties, shape, final} = input
  const ids: string[] = []
  const rootIds: string[] = []

  await repo.tx(async tx => {
    const parent = await tx.get(parentId)
    if (!parent) throw new Error(`reconcile-markdown-subtree: parent ${parentId} not found`)
    const {workspaceId} = parent
    tx.assertWritableWorkspace(workspaceId)

    // Parse only after admission so a closed workspace is refused before the
    // potentially expensive markdown work begins.
    const parsed: ParsedBlock[] = parseAgentMarkdown(input.markdown, shape)

    // This subtree's existing blocks, in pre-order (the target we reconcile
    // onto). Walk children depth-first following ONLY tagged blocks, so user
    // content interleaved under the parent is skipped and never touched.
    const existing: BlockData[] = []
    const collect = async (pid: string): Promise<void> => {
      for (const child of await tx.childrenOf(pid, workspaceId)) {
        if (child.properties?.[SUBTREE_KEY_PROP] !== key) continue
        existing.push(child)
        await collect(child.id)
      }
    }
    await collect(parentId)

    const trailing = final ? existing.slice(parsed.length) : []
    if (properties?.['agent:reply'] === true) {
      // Links to a pruned node's owned property rows can still go stale
      // when subtree deletion removes them.
      const prunedIds = new Set(trailing.map(row => row.id))
      await markDanglingReplyLinks(tx, workspaceId, parsed, prunedIds)
    }

    // Where the next node goes under each real parent: right after the last
    // node placed there, so siblings follow the text's order, and before
    // whatever comes next, so a block the user added after the reply can't
    // split it. Under a parent with no node placed yet, after its last child:
    // the reply lands after existing content.
    const slotByParent = new Map<string, {after: string | null, before?: string | null}>()
    const keyForNext = async (realParentId: string): Promise<string> => {
      let slot = slotByParent.get(realParentId)
      if (slot?.before === undefined) {
        const keys = (await tx.childrenOf(realParentId, workspaceId)).map(child => child.orderKey)
        const after = slot?.after ?? keys.at(-1) ?? null
        // Strictly greater: `keyBetween` has no room between equal keys.
        slot = {after, before: after === null ? null : keys.find(orderKey => orderKey > after) ?? null}
      }
      const orderKey = keyBetween(slot.after, slot.before ?? null)
      slotByParent.set(realParentId, {...slot, after: orderKey})
      return orderKey
    }

    const idMap = new Map<string, string>()          // parsed id → real id
    const blockProps = parsed.length > existing.length
      ? {...await resolveAgentDayProperties(repo, tx, workspaceId, properties), [SUBTREE_KEY_PROP]: key}
      : undefined

    for (let i = 0; i < parsed.length; i += 1) {
      const node = parsed[i]
      const realParentId = node.parentId ? idMap.get(node.parentId)! : parentId
      const match = i < existing.length ? existing[i] : undefined

      if (match) {
        // Reconcile the block already at this pre-order position: update its
        // content, and re-parent it (after the node before it in the text) only
        // if its PARENT drifted. Otherwise its order key is left alone — a no-op on
        // the common append-only stream (stable prefix, growing tail); and a
        // deliberate boundary otherwise, so a user block wedged between two
        // matched reply nodes isn't evicted just to close the gap (see the
        // function's BOUNDARY note).
        idMap.set(node.id, match.id)
        if (match.content !== node.content) {
          await tx.update(match.id, {content: node.content})
        }
        if (match.parentId !== realParentId) {
          await tx.move(match.id, {parentId: realParentId, orderKey: await keyForNext(realParentId)})
        } else {
          slotByParent.set(realParentId, {after: match.orderKey})
        }
      } else {
        const id = crypto.randomUUID()
        await tx.create({
          id,
          workspaceId,
          parentId: realParentId,
          orderKey: await keyForNext(realParentId),
          content: node.content,
          properties: blockProps,
        })
        idMap.set(node.id, id)
      }

      const realId = idMap.get(node.id)!
      ids.push(realId)
      if (!node.parentId) rootIds.push(realId)
    }

    // Trailing extras: tagged blocks past the end of the parsed tree — only
    // reachable when the final text parses to FEWER nodes than an earlier
    // streamed tick (e.g. resultText trimmed a trailing bullet, or a failed
    // run collapses a streamed outline to a single note block). In pre-order
    // a parent precedes its children, so the trailing slice is closed under
    // descendants; delete it leaf-first (reverse order) so no parent orphans
    // a child. Only on `final` — a mid-stream tick must not delete a tail it
    // simply hasn't re-streamed yet.
    for (const doomed of trailing.toReversed()) {
      // Salvage the user's OWN content: a block the user nested under this
      // reply node isn't tagged with our key, so `collect` never saw it and
      // it isn't in the doomed set. `tx.delete` is a single-row soft-delete
      // (no cascade), so leaving it would strand it under a tombstone and it
      // would vanish from the outline. Reparent any such foreign child up to
      // the doomed node's parent BEFORE deleting — deleting leaf-first means
      // the doomed node's own tagged children are already gone, so only
      // foreign children remain, and a child under a parent that is itself
      // doomed bubbles up again until it lands under a surviving ancestor.
      const target = doomed.parentId ?? parentId
      // Visible view: a property field row is machinery OWNED by `doomed`
      // (not foreign content), so it must not be rescued/reparented — it
      // goes with `doomed` in the subtree-delete below.
      const foreign = (await tx.childrenOf(doomed.id, workspaceId, {propertyChildren: 'none'}))
        .filter(child => child.properties?.[SUBTREE_KEY_PROP] !== key)
      if (foreign.length > 0) {
        // Land the rescued children in the doomed node's OWN slot (between
        // it and its next sibling), keeping their relative order, rather
        // than at the parent's end. Slot-anchoring is what makes order
        // correct regardless of the reverse (leaf-first) walk: each doomed
        // sibling's children land at that sibling's position, so notes
        // under an earlier reply node stay before notes under a later one,
        // and neither jumps past unrelated content that followed the reply.
        const siblings = await tx.childrenOf(target, workspaceId)
        const doomedIdx = siblings.findIndex(sibling => sibling.id === doomed.id)
        const nextKey = doomedIdx >= 0 ? siblings[doomedIdx + 1]?.orderKey ?? null : null
        let lower: string | null = doomed.orderKey ?? null
        for (const child of foreign) {
          const upper = nextKey !== null && (lower === null || nextKey > lower) ? nextKey : null
          const orderKey = keyBetween(lower, upper)
          // The person's own block, moved by the reconcile, not by them:
          // a bookkeeping write, so it gains no author and no edit time.
          await tx.move(child.id, {parentId: target, orderKey}, {skipMetadata: true})
          lower = orderKey
        }
      }
      // Subtree-delete (not single-row): after foreign content is rescued
      // above, `doomed`'s only remaining descendants are its own property
      // field/value machinery, which must be tombstoned with it rather
      // than stranded live under the tombstone (§9). True pre-flip too:
      // the backfill mints that machinery before the workspace reads it,
      // and `propertyChildren` recognizes it on the bit.
      // eslint-disable-next-line no-restricted-syntax -- programmatic delete: agent bridge reconciling a markdown subtree, not a user gesture
      await deleteSubtreeInTx(tx, doomed.id)
    }
  }, agentTxOptions('reconcile-markdown-subtree', {undoable: input.undoable}))

  return {ids, rootIds}
}

const updateRuntimeBlock = async (
  repo: Repo,
  input: UpdateBlockInput,
): Promise<BlockData | null> => {
  await refuseDanglingBlockRefs(repo, 'update-block', [input.content], async () =>
    (await repo.load(input.id))?.content ?? null)
  // Read INSIDE the tx so a merge-update is an ATOMIC read-modify-write.
  // repo.tx runs its whole body in one db.writeTransaction, which SQLite
  // serializes against every other writer — so no concurrent update to the
  // same block can land between this read and this write. A prior
  // repo.load-then-merge OUTSIDE the tx had a TOCTOU: a full-map write built
  // from a stale snapshot clobbered any property another writer set in the
  // gap (e.g. an agent-dispatch orphan-clear reverting a channel task's
  // concurrently-written agent:status back to `running`).
  let found = false
  await repo.tx(async tx => {
    const before = await tx.get(input.id)
    if (!before || before.deleted) return
    found = true
    if (input.expectedContent !== undefined && before.content !== input.expectedContent) {
      throw new Error(
        `update-block: block ${input.id}'s content is not the expectedContent passed — nothing was written. `
        + `Its current content is: ${contentEcho(before.content)}. `
        + 'Re-plan against it, or use edit-block to change one passage.',
      )
    }
    const encoded = await resolveAgentDayProperties(repo, tx, before.workspaceId, input.properties)
    // Resolving a day can repair this very owner when it references itself.
    const nextProperties = encoded === undefined
      ? undefined
      : input.replaceProperties
        ? structuredClone(encoded)
        : {...(await tx.get(input.id))!.properties, ...encoded}
    // Agent properties arrive encoded. Pass the bag to tx.update so the
    // workspace's storage mode governs validation and child materialization.
    await tx.update(input.id, {
      ...(input.content !== undefined ? {content: input.content} : {}),
      ...(nextProperties !== undefined ? {properties: nextProperties} : {}),
    })
  }, agentTxOptions('update-block', {undoable: input.undoable}))

  if (!found) throw new Error(`updateBlock: block ${input.id} not found`)
  return withGrainWarnings(repo, await repo.load(input.id), input.properties)
}

const moveRuntimeBlock = async (
  repo: Repo,
  input: MoveBlockInput,
): Promise<BlockData | null> => {
  await runAgentMutator(repo, 'move-block', move, input)
  return repo.load(input.id)
}

const deleteRuntimeBlock = async (
  repo: Repo,
  input: DeleteBlockInput,
): Promise<DeleteBlockResult> => {
  // Programmatic delete: the agent bridge is not a UI gesture, so the UI-layer
  // deletion guards deliberately don't apply.
  await runAgentMutator(repo, 'delete-block', deleteBlock, input)
  return {id: input.id, deleted: true}
}

const restoreRuntimeBlock = async (
  repo: Repo,
  input: RestoreBlockInput,
): Promise<BlockData | null> => {
  await runAgentMutator(repo, 'restore-block', restoreBlock, input)
  return repo.load(input.id)
}

const extensionBlockProperties = (
  existing: BlockProperties | undefined,
  label: string | null,
  description: string | null,
): BlockProperties => {
  // Extensions are identified by `extension:name` only — install no
  // longer writes an alias or tags PAGE_TYPE. An aliased block whose
  // content is its own source would have that source mirrored into an
  // alias by the content↔alias parity processor
  // (`@/plugins/alias/syncProcessor.ts`).
  return {
    ...(existing ?? {}),
    ...(label ? {[extensionNameProp.name]: extensionNameProp.codec.encode(label)} : {}),
    // `description ?? ''` keeps an explicit clear (`--description ""`)
    // distinguishable from "leave existing description alone" (null).
    ...(description !== null
      ? {[extensionDescriptionProp.name]: extensionDescriptionProp.codec.encode(description ?? '')}
      : {}),
  }
}

const resolveWorkspaceId = (repo: Repo): string => {
  if (repo.activeWorkspaceId) return repo.activeWorkspaceId
  // Shared by the extension verbs and the property audit — keep the message
  // verb-agnostic rather than naming whichever caller came first.
  throw new Error('this command requires an active workspace')
}

const installRuntimeExtension = async (
  repo: Repo,
  input: InstallExtensionInput,
  context: AgentRuntimeContext,
): Promise<InstallExtensionResult> => {
  const source = normalizeExtensionSource(input.source)
  if (!source) throw new Error('install-extension requires non-empty source')

  // description=null means "leave existing description untouched on update,
  // skip writing it on first install". An explicit empty string clears it.
  const description = input.description === undefined ? null : input.description

  // Message-quality check for a caller-supplied id (issue #456), as in
  // createBlock — `tx.create` is the enforcement point and would reject this
  // id anyway; this names the command, before any lookup or write.
  //
  // Validated RAW, and ahead of the `existing` lookup below, because both the
  // trim on `installedId` and the lookup itself would otherwise LAUNDER a
  // malformed value: `"<uuid>\n"` trims to a canonical id, so the block would
  // be stored (or matched) under an id silently DIFFERENT from the string the
  // caller passed — precisely the normalization @/data/blockId's case policy
  // refuses to do for hex case, and inconsistent with create-block, which
  // never trims. An id is an opaque token; whitespace in one is a caller bug
  // worth reporting, not something to quietly absorb.
  if (input.id !== undefined && input.id !== '') {
    assertCanonicalBlockId(input.id, 'installExtension')
  }

  const label = input.label?.trim() || null
  const sourceHash = await hashExtensionSource(source)
  const workspaceId = resolveWorkspaceId(repo)
  // Use the direct-SQL lookup rather than the cached
  // `repo.query.findExtensionBlocks`: a fresh install + immediate
  // re-install in the same tick (common in tests + scripted agent
  // flows) needs to see the just-written row before query-cache
  // invalidation has fired. Same reason set-extension-enabled and
  // uninstall use this path.
  const existing = (input.id || label)
    ? (await findExtensionBlock(repo, workspaceId, {
        id: input.id,
        label: label ?? undefined,
      }))?.block ?? null
    : null

  // Mint a first install's id HERE rather than inside `tx.create`, so the
  // candidate row below — and every contribution source, error and warning
  // resolved from it — already carries the id the block will be stored under.
  // A synthetic stand-in would put a nonexistent id in `--verify`'s output.
  const targetId = existing?.id ?? (input.id?.trim() || uuidv4())
  // The row this source WOULD produce. Only `id`, `content` and `workspaceId`
  // are read from it; the rest is what a first install's row will hold once
  // the tx below places it under its parent.
  const candidate: BlockData = existing
    ? {...existing, content: source}
    : {
        id: targetId,
        workspaceId,
        parentId: null,
        orderKey: '',
        content: source,
        properties: {},
        references: [],
        createdAt: 0,
        updatedAt: 0,
        userUpdatedAt: 0,
        createdBy: repo.user.id,
        updatedBy: repo.user.id,
        deleted: false,
      }
  // Was THIS device already running this block? If so the trust decision has
  // been made and the update arrives through the same authorized local channel
  // (the paired bridge), so the install re-pins to the new source below rather
  // than leaving the extension silently dead until someone re-enables it. A
  // block this device never approved stays unapproved: install is not where
  // trust gets granted for the first time.
  const liveness = await resolveInstallLiveness(
    repo, workspaceId, existing, context.safeMode, Boolean(input.verify))
  // Every gate this install reads answers TWO questions at once — does the new
  // source run here, and may the install re-pin the device's approval to it —
  // and an unread gate answers neither. Refusing is the only response that
  // keeps them together; the alternative both skips the check and pins the
  // source it skipped. Transient by nature, so the remedy is to retry.
  if (liveness.kind === 'unreadable' && !input.allowPresetChange) {
    throw new Error(
      `install-extension: ${liveness.why}, so the value-preset check can tell neither whether `
      + 'this install goes live nor which toggles the new source resolves behind, and would '
      + 'judge it on a partial view. Refusing rather than installing on one; retry, or pass '
      + '--allow-preset-change to install without the check.',
    )
  }
  const goesLive = liveness.kind === 'live'

  // Executing the candidate is what reveals the codecs it registers, and #67
  // says install is not where trust is granted — so it happens only when this
  // install is itself what makes the source run, or when `--verify` asks for
  // the evaluation explicitly, which is what it has always meant.
  let resolution: Awaited<ReturnType<typeof resolveExtensionInIsolation>> | undefined
  let presetScan: PresetIdentityScan = {conflicts: [], syncGap: null}
  if (goesLive || input.verify) {
    // BEFORE the write, and before the re-pin + reload below: a refusal must
    // leave nothing behind. Writing the source and then refusing would change
    // the block's hash, which un-pins the approved version on this device and
    // stops a working extension dead — a silent side effect of saying no.
    resolution = await resolveExtensionInIsolation(
      repo, candidate, liveness.kind === 'unreadable' ? new Map() : liveness.overrides)
    if (liveness.kind !== 'unreadable') {
      // The scan's inputs are split between the CAPTURED workspace (the
      // definition rows) and the ACTIVE one (`repo.valuePresetCores` and
      // `context.runtime`, both re-filtered on a workspace switch), and
      // compiling the candidate is an await a switch can land inside.
      // Comparing the two answers about neither: an extension-owned preset
      // absent from the new workspace reads as "nothing registers this id",
      // which skips the conflict. Re-checked in the writing tx too, where the
      // same switch would re-pin this workspace's extension off a scan that
      // never saw it.
      assertInstallScanWorkspace(repo, workspaceId)
      presetScan = await findPresetIdentityConflicts(
        repo, workspaceId, presetRegistryAfter(context, resolution, targetId, workspaceId))
    }
  }
  const presetConflicts = presetScan.conflicts
  // Refuse only when the install is what makes the new codec live. A conflict
  // found under `--verify` on a block that will not run is a fact about a
  // future enable, not a re-typing this command performs — it is REPORTED
  // (below) and the enable path is #1046.
  if (presetConflicts.length > 0 && goesLive && !input.allowPresetChange) {
    // A candidate that transpiled and then THREW contributes nothing, which
    // the diff correctly reads as dropping every id it used to register. The
    // crash is then the CAUSE and the dropped id only its consequence, so the
    // refusal has to carry it — naming the consequence alone sends the reader
    // looking for a preset change that is not there. A candidate that errored
    // and still registered everything is the other case: the errors are worth
    // printing, but claiming they explain the conflict would be a guess.
    const dropped = presetConflicts.some(conflict =>
      conflict.differences.some(line => line.includes('no core registers this id')))
    const loadErrors = (resolution?.errors ?? [])
      .map(error => `  ${error.name ? `${error.name}: ` : ''}${error.message}`)
      .join('\n')
    throw new Error(
      presetIdentityRefusal(presetScan, label ? JSON.stringify(label) : targetId, workspaceId)
      + (loadErrors === '' ? '' : `\nThe new source also failed to load${
        dropped ? ', which is why it registers less than it used to' : ''}:\n${loadErrors}`),
    )
  }
  const presetChanges: {presetChanges?: PresetIdentityConflict[]} =
    presetConflicts.length > 0 ? {presetChanges: presetConflicts} : {}
  // Reported unasked when the candidate failed to load: an install that stores
  // source nothing can run is worth saying so about, and it is what makes
  // skipping the preset diff above legible rather than silent.
  const verification = resolution && (input.verify || resolution.errors.length > 0)
    ? describeVerification(resolution, candidate)
    : undefined

  if (existing) {
    const typeSnapshot = repo.snapshotTypeRegistries()
    await repo.tx(async tx => {
      assertInstallScanWorkspace(repo, workspaceId)
      const current = await tx.get(existing.id)
      if (!current) throw new Error(`Extension block ${existing.id} disappeared before update`)
      const properties = extensionBlockProperties(current.properties, label, description)
      await tx.update(existing.id, {
        content: source,
        properties,
      })
      await repo.addTypeInTx(tx, existing.id, EXTENSION_TYPE, {}, typeSnapshot)
    }, {scope: ChangeScope.BlockDefault, description: `agent runtime install extension ${label ?? existing.id}`})
    // Both conditions say the same thing: never pin a source this install did
    // not compare. `live` is the only arm that executed the candidate and
    // diffed its presets (see `InstallLiveness`); `pinnable` covers a source
    // that did not transpile — that conclusion is what let the scan skip the
    // diff, and `approveExtension` transpiles a SECOND time, so a first
    // failure that was transient would otherwise succeed here unrefused.
    if (liveness.kind === 'live' && resolution?.pinnable !== false) {
      // Best-effort otherwise: a source that no longer transpiles can't be
      // pinned, and that failure belongs to verify/reload, not to the install.
      await approveExtension(existing.id, source).catch(() => undefined)
    }
    const reloaded = input.reload !== false
    if (reloaded) refreshAppRuntime()
    const updated = await repo.load(existing.id)
    const runState = updated ? await readRunState(repo, workspaceId, updated) : undefined
    const hint = runState ? runStateHint(runState, label ? `"${label}"` : existing.id, sourceHash) : undefined
    return {
      id: existing.id,
      sourceHash,
      inserted: false,
      label,
      reloaded,
      ...(runState ?? {}),
      ...(hint ? {hint} : {}),
      ...presetChanges,
      ...(verification ? {verification} : {}),
    }
  }

  const parentIdFromInput = input.parentId?.trim() || null
  const defaultParent = parentIdFromInput
    ? null
    : await repo.query.aliasLookup({workspaceId, alias: agentExtensionsParentAlias}).load() as BlockData | null

  // Minted (or taken from the caller) above, where the candidate row the
  // preset check resolves from needed it.
  const installedId = targetId
  const typeSnapshot = repo.snapshotTypeRegistries()
  await repo.tx(async tx => {
    // As on the update path: the alias lookup above is an await a workspace
    // switch can land inside, which would leave `typeSnapshot` read from one
    // workspace while every `tx.create` below writes the extension root,
    // container and block into another. Refuse rather than write that tree.
    assertInstallScanWorkspace(repo, workspaceId)
    let rootId = parentIdFromInput ?? defaultParent?.id ?? null
    if (!rootId) {
      const rootSiblings = await tx.childrenOf(null, workspaceId)
      rootId = await tx.create({
        workspaceId,
        parentId: null,
        orderKey: keyAtEnd(rootSiblings.at(-1)?.orderKey ?? null),
        content: agentExtensionsParentAlias,
      })
      await repo.addTypeInTx(
        tx,
        rootId,
        PAGE_TYPE,
        {[aliasesProp.name]: [agentExtensionsParentAlias]},
        typeSnapshot,
      )
    }

    // When a label is supplied (the common case), nest the extension
    // block under a labelled container child of the agent-extensions
    // root. This leaves room for the user to keep notes / configuration
    // pages / etc. as siblings of the extension code block, instead of
    // every install being a flat sibling of every other install. The
    // extension block itself is identified by `extension:name`, not an
    // alias (see extensionBlockProperties), so it carries no PAGE_TYPE /
    // alias to keep its source out of the alias index.
    let parentId = rootId
    if (label && !parentIdFromInput) {
      const rootChildren = await tx.childrenOf(rootId, workspaceId)
      const existingContainer = rootChildren.find(
        child => child.content === label && !child.deleted,
      )
      if (existingContainer) {
        parentId = existingContainer.id
      } else {
        parentId = await tx.create({
          workspaceId,
          parentId: rootId,
          orderKey: keyAtEnd(rootChildren.at(-1)?.orderKey ?? null),
          content: label,
        })
        await repo.addTypeInTx(tx, parentId, PAGE_TYPE, {}, typeSnapshot)
      }
    }

    const siblings = await tx.childrenOf(parentId, workspaceId)
    const properties = extensionBlockProperties(undefined, label, description)
    await tx.create({
      id: installedId,
      workspaceId,
      parentId,
      orderKey: keyAtEnd(siblings.at(-1)?.orderKey ?? null),
      content: source,
      properties,
    })
    await repo.addTypeInTx(tx, installedId, EXTENSION_TYPE, {}, typeSnapshot)
  }, {scope: ChangeScope.BlockDefault, description: `agent runtime install extension ${label ?? 'unnamed'}`})

  const reloaded = input.reload !== false
  if (reloaded) refreshAppRuntime()
  // A first install grants no trust and sets no intent, so it does NOT run
  // yet. Saying so here is the point: the old result looked identical to a
  // successful update, which is how an install could appear to work while
  // nothing it declared was ever registered.
  const installed = await repo.load(installedId)
  const runState = installed ? await readRunState(repo, workspaceId, installed) : undefined
  const hint = runState ? runStateHint(runState, label ? `"${label}"` : installedId, sourceHash) : undefined
  return {
    id: installedId,
    sourceHash,
    inserted: true,
    label,
    reloaded,
    ...(runState ?? {}),
    ...(hint ? {hint} : {}),
    ...presetChanges,
    ...(verification ? {verification} : {}),
  }
}

/** Approve the stored source if it is the one the caller named, or, when they
 *  named none, the one this device already approved. */
const approveNamedSource = async (
  {block, label}: ExtensionLookupResult,
  named: string | undefined,
): Promise<void> => {
  const stored = block.content ?? ''
  const storedHash = await hashExtensionSource(stored)
  const wanted = named ?? (await readApproval(block.id))?.sourceHash
  if (storedHash !== wanted) {
    // The stored hash is left out: pasted back, it would approve source nobody read.
    throw new Error(`Not enabling "${label ?? block.id}": ${named
      ? 'the stored source is not the source --hash names'
      : 'this device has not approved the stored source, and no --hash names it'}. `
      + 'Run install-extension with a file you have read; it returns the sourceHash to pass as --hash.')
  }
  await approveExtension(block.id, stored)
}

const setExtensionEnabled = async (
  repo: Repo,
  input: SetExtensionEnabledInput,
): Promise<SetExtensionEnabledResult> => {
  const workspaceId = resolveWorkspaceId(repo)
  if (!input.id?.trim() && !input.label?.trim()) {
    throw new Error('set-extension-enabled requires `id` or `label`')
  }

  const found = await findExtensionBlock(repo, workspaceId, input)
  if (!found) {
    throw new Error(`No installed extension matches "${input.id ?? input.label}"`)
  }

  // Enable grants device-local trust (issue #67). The stored source is synced,
  // so another member can change it between the caller's review and this call:
  // the grant goes to the source the caller names, never to whatever is stored.
  // Disable leaves the grant intact and only flips intent, so it propagates
  // across devices through the intent gate.
  if (input.enabled) await approveNamedSource(found, input.sourceHash)

  const prefsBlock = await getPluginPrefsBlock(repo, workspaceId, repo.user, extensionsPrefsType)
  const current = prefsBlock.peekProperty(extensionsOverridesProp) ?? new Map<string, boolean>()
  // User-installed extensions have `defaultEnabled: false`, so the
  // applyToggle convention is "absent = disabled, present-true = enabled".
  // We reuse the same map normalization the settings UI uses so the
  // override surface stays consistent between the two entry points.
  const handle = userExtensionToggle(found.block)
  const next = applyToggle(current, handle, input.enabled)
  const changed = next.size !== current.size
    || [...next.entries()].some(([id, value]) => current.get(id) !== value)

  if (changed) {
    await prefsBlock.set(extensionsOverridesProp, next)
  }
  // Re-pinning an already-enabled extension (changed === false) writes no
  // intent, so the prefs-block subscription won't fire a refresh — do it
  // explicitly so the freshly approved source takes effect.
  if (input.enabled && !changed) {
    refreshAppRuntime()
  }

  return {id: found.block.id, label: found.label, enabled: input.enabled, changed}
}

const uninstallRuntimeExtension = async (
  repo: Repo,
  input: UninstallExtensionInput,
): Promise<UninstallExtensionResult> => {
  const workspaceId = resolveWorkspaceId(repo)
  if (!input.id?.trim() && !input.label?.trim()) {
    throw new Error('uninstall-extension requires `id` or `label`')
  }

  const found = await findExtensionBlock(repo, workspaceId, input)
  if (!found) {
    throw new Error(`No installed extension matches "${input.id ?? input.label}"`)
  }

  // Soft-delete via tx so the change flows through powersync and
  // refreshAppRuntime pulls a clean extension list on next reload.
  // We mirror the install path's scope/description naming for
  // grep-ability in the change log.
  await repo.tx(async tx => {
    // eslint-disable-next-line no-restricted-syntax -- programmatic delete: extension uninstall via the agent bridge, no UI entry point
    await tx.delete(found.block.id)
  }, {
    scope: ChangeScope.BlockDefault,
    description: `agent runtime uninstall extension ${found.label ?? found.block.id}`,
  })

  // Drop this device's trust grant + cached compiled output for the block
  // (issue #67): the block is gone, so its approval row would otherwise be
  // a true orphan. Best-effort — uninstall must not fail on a flaky delete.
  await revokeExtensionApproval(found.block.id)

  refreshAppRuntime()
  return {id: found.block.id, label: found.label, removed: true}
}

const isActionDependenciesInput = (value: unknown): value is Record<string, unknown> =>
  value === undefined || isRecord(value)

const fakeUiStateBlock = (repo: Repo) => ({repo}) as unknown as Block

const runtimeBlock = (
  repo: Repo,
  id: unknown,
) => isString(id) && id ? repo.block(id) : null

/** The id a dependency's fallback chain actually selects. `runtimeBlock`'s
 *  `??` chain expressed as the ID rather than the facade, so the workspace
 *  guard can validate exactly what the handler is handed instead of
 *  re-deciding precedence over the raw fields — an ignored back-compat id
 *  belonging to another workspace must not refuse a request whose effective
 *  dependencies are all local. */
const chosenBlockId = (...candidates: readonly unknown[]): string | undefined =>
  candidates.find((id): id is string => isString(id) && id !== '')

const contributorsEnabled = (context: AgentRuntimeContext): boolean =>
  context.runtime.read(sameTxProcessorsFacet).has(contributorAttributionProcessor.name)

/** The attribution processor's refusal, asked BEFORE a command's expensive or
 *  unattributed first step — the one its own transaction-time check comes too
 *  late for. */
const refuseUnchosenContributor = (
  context: AgentRuntimeContext,
  command: {contributorId?: string | null},
): void => {
  if (contributorsEnabled(context) && command.contributorId === undefined) {
    throw new Error(CHOOSE_CONTRIBUTOR_MESSAGE)
  }
}

const requireComments = (context: AgentRuntimeContext): void => {
  if (!context.runtime.read(queriesFacet).has(THREAD_IDS_FOR_BLOCK_QUERY)) {
    throw new Error('Enable the Comments plugin to read or write comment threads.')
  }
}

const runRuntimeAction = async (
  command: KnownAgentCommand,
  context: AgentRuntimeContext,
) => {
  const actionId = requireString(command.id ?? command.actionId, 'actionId')
  const action = context.actions.find(candidate => candidate.id === actionId)
  if (!action) throw new Error(`Action not found: ${actionId}`)

  if (!isActionDependenciesInput(command.dependencies)) {
    throw new Error('dependencies must be an object')
  }

  const dependencies = command.dependencies ?? {}
  const uiStateBlockId = chosenBlockId(dependencies.uiStateBlockId, command.uiStateBlockId)
  const blockId = chosenBlockId(dependencies.blockId, command.blockId)
  const realUiStateBlock = runtimeBlock(context.repo, uiStateBlockId)
  const uiStateBlock = realUiStateBlock ?? fakeUiStateBlock(context.repo)
  const block = runtimeBlock(context.repo, blockId) ?? uiStateBlock

  if (action.context === 'edit-mode-cm' || action.context === 'property-editing') {
    throw new Error(
      `Action ${action.id} runs in ${action.context}; bridge run-action cannot provide editor/input UI dependencies`,
    )
  }

  if (contributorsEnabled(context)) {
    throw new Error('run-action is unavailable while Contributors is enabled: UI action handlers can retain an unbound repository. Use graph commands or eval with the supplied repo instead.')
  }

  const selectedBlockIds = Array.isArray(dependencies.selectedBlockIds)
    ? dependencies.selectedBlockIds.filter(isString)
    : []
  const selectedBlocks = selectedBlockIds.map(id => context.repo.block(id))
  const anchorBlockId = chosenBlockId(dependencies.anchorBlockId)
  const anchorBlock = runtimeBlock(context.repo, anchorBlockId)

  // Imperative runner (no React context), so scopeRootId isn't injected
  // by useShortcutSurfaceActivations. Forward a caller-supplied one, else
  // derive the panel scope — but only from a REAL ui-state block;
  // `fakeUiStateBlock` is a bare {repo} with no peekProperty.
  const scopeRootId = isString(dependencies.scopeRootId)
    ? dependencies.scopeRootId
    : realUiStateBlock?.peekProperty(topLevelBlockIdProp)

  // Route imperative agent dispatch through the same `invokeAction` choke the
  // keyboard / pointer / runActionById paths use, so the action-dispatch
  // middleware (and the behaviour decorators migrated off `actionTransformsFacet`)
  // cover M-x-style dispatch too — otherwise calling `action.handler` directly
  // would skip the decorators the effective action no longer carries.
  const deps = {
    uiStateBlock,
    block,
    selectedBlocks,
    anchorBlock,
    scopeRootId,
  } as BaseShortcutDependencies
  const trigger = new CustomEvent('agent-runtime:run-action', {detail: {actionId}})
  let returned: unknown
  try {
    returned = await invokeAction(context.runtime, {action, deps, trigger})
  } catch (handlerError) {
    // Bubble up with action context so the CLI shows "which action
    // failed", not just an opaque dispatcher message.
    const prefix = `Action ${action.id} (${action.context}) threw: `
    if (handlerError instanceof Error) {
      handlerError.message = `${prefix}${handlerError.message}`
      throw handlerError
    }
    throw new Error(`${prefix}${String(handlerError)}`, {cause: handlerError})
  }

  return {
    id: action.id,
    description: action.description,
    context: action.context,
    ok: true,
    returnedUndefined: returned === undefined,
    returned: returned === undefined ? null : returned,
  }
}

// ----- backlinks / grouped-backlinks --------------------------------

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

interface HydratedBlockRef {
  id: string
  content: string
  types: string[]
  deepLink: string
}

const deepLinkFor = (workspaceId: string, blockId: string): string =>
  `#${workspaceId}/${blockId}`

const HYDRATE_BLOCK_REFS_SQL = `
  SELECT b.id AS id, b.content AS content,
         b.properties_json AS properties_json, b.workspace_id AS workspace_id
  FROM json_each(?) j
  JOIN blocks b ON b.id = j.value
  WHERE b.deleted = 0
`

interface HydrateRow {
  id: string
  content: string | null
  properties_json: string | null
  workspace_id: string | null
}

/** Hydrate a list of block ids into {id, content, types, deepLink},
 *  preserving the input order. One JSON-array bind regardless of count
 *  (avoids the SQLite parameter ceiling on heavily-linked targets). */
const hydrateBlockRefs = async (
  repo: Repo,
  fallbackWorkspaceId: string,
  ids: readonly string[],
): Promise<HydratedBlockRef[]> => {
  if (ids.length === 0) return []
  const rows = await repo.db.getAll<HydrateRow>(HYDRATE_BLOCK_REFS_SQL, [JSON.stringify(ids)])
  const byId = new Map(rows.map(row => [row.id, row]))
  return ids.map(id => {
    const row = byId.get(id)
    let types: string[] = []
    if (row?.properties_json) {
      try {
        const properties = JSON.parse(row.properties_json) as Record<string, unknown>
        types = [...getBlockTypes({properties: properties as BlockProperties})]
      } catch {
        types = []
      }
    }
    return {
      id,
      content: row?.content ?? '',
      types,
      deepLink: deepLinkFor(row?.workspace_id ?? fallbackWorkspaceId, id),
    }
  })
}

const SOURCE_FIELDS_SQL = `
  SELECT DISTINCT source_id, source_field
  FROM block_references
  WHERE workspace_id = ? AND target_id = ?
`

/** Map each backlink source to the set of source_fields it referenced the
 *  target through. `''` means a plain text wikilink; other values are
 *  projected property refs (groupWith, next-review-date, …). */
const sourceFieldsByBacklink = async (
  repo: Repo,
  workspaceId: string,
  targetId: string,
): Promise<Map<string, string[]>> => {
  const rows = await repo.db.getAll<{source_id: string, source_field: string}>(
    SOURCE_FIELDS_SQL,
    [workspaceId, targetId],
  )
  const out = new Map<string, Set<string>>()
  for (const row of rows) {
    let set = out.get(row.source_id)
    if (!set) {
      set = new Set()
      out.set(row.source_id, set)
    }
    set.add(row.source_field)
  }
  return new Map([...out].map(([id, set]) => [id, [...set].sort()]))
}

const resolveBlockWorkspaceId = async (
  repo: Repo,
  blockId: string,
  override: unknown,
): Promise<string> => {
  const asserted = await readableWorkspaceOverride(repo, override)
  const data = await repo.load(blockId)
  if (asserted) {
    if (data && data.workspaceId !== asserted) {
      throw new Error(`Block ${blockId} is in workspace ${data.workspaceId}, not ${asserted}.`)
    }
    return asserted
  }
  if (data?.workspaceId) return data.workspaceId
  if (repo.activeWorkspaceId) return repo.activeWorkspaceId
  throw new Error(`Cannot resolve a workspace for block ${blockId}; pass workspaceId`)
}

const parseFilterSpec = (value: unknown): BacklinksFilterSpec | undefined => {
  if (value === undefined) return undefined
  if (value === 'none' || value === 'stored' || value === 'effective') return value
  if (isRecord(value)) return value as BacklinksFilter
  throw new Error("filter must be 'none' | 'stored' | 'effective' or a BacklinksFilter object")
}

const parseGroupingSpec = (value: unknown): GroupedBacklinksGroupingSpec | undefined => {
  if (value === undefined) return undefined
  if (value === 'user' || value === 'none') return value
  if (isRecord(value)) return value as Partial<GroupedBacklinksConfig>
  throw new Error("grouping must be 'user' | 'none' or a grouping-config object")
}

interface BacklinksCommandResult {
  target: HydratedBlockRef
  workspaceId: string
  total: number
  filter: BacklinksFilter | null
  backlinks: Array<HydratedBlockRef & {sourceFields: string[]}>
}

const runBacklinksCommand = async (
  repo: Repo,
  command: KnownAgentCommand,
): Promise<BacklinksCommandResult> => {
  const id = await resolveRawBlockRef(repo, requireString(command.blockId ?? command.id, 'blockId'), command.workspaceId)
  const workspaceId = await resolveBlockWorkspaceId(repo, id, command.workspaceId)
  const filter = await resolveBacklinksFilter(repo, workspaceId, id, parseFilterSpec(command.filter))

  const ids = await repo.query[BACKLINKS_FOR_BLOCK_QUERY]({
    workspaceId,
    id,
    ...(filter ? {filter} : {}),
  }).load()

  const [hydrated, fieldsBySource, [target]] = await Promise.all([
    hydrateBlockRefs(repo, workspaceId, ids),
    sourceFieldsByBacklink(repo, workspaceId, id),
    hydrateBlockRefs(repo, workspaceId, [id]),
  ])

  return {
    target,
    workspaceId,
    total: ids.length,
    filter: filter ?? null,
    backlinks: hydrated.map(ref => ({
      ...ref,
      sourceFields: fieldsBySource.get(ref.id) ?? [],
    })),
  }
}

interface GroupedBacklinksCommandGroup {
  groupId: string
  label: string
  fallback: boolean
  deepLink: string | null
  members: HydratedBlockRef[]
}

interface GroupedBacklinksCommandResult {
  target: HydratedBlockRef
  workspaceId: string
  total: number
  filter: BacklinksFilter | null
  grouping: GroupedBacklinksConfig
  groups: GroupedBacklinksCommandGroup[]
}

const runGroupedBacklinksCommand = async (
  repo: Repo,
  command: KnownAgentCommand,
): Promise<GroupedBacklinksCommandResult> => {
  const id = await resolveRawBlockRef(repo, requireString(command.blockId ?? command.id, 'blockId'), command.workspaceId)
  const workspaceId = await resolveBlockWorkspaceId(repo, id, command.workspaceId)
  const filter = await resolveBacklinksFilter(repo, workspaceId, id, parseFilterSpec(command.filter))
  const grouping = await resolveGroupedBacklinksConfig(
    repo,
    workspaceId,
    id,
    parseGroupingSpec(command.grouping),
  )

  const result = await repo.query[GROUPED_BACKLINKS_FOR_BLOCK_QUERY]({
    workspaceId,
    id,
    groupingConfig: grouping,
    ...(filter ? {filter} : {}),
  }).load() as GroupedBacklinksResult

  const memberIds = [...new Set(result.groups.flatMap(group => group.sourceIds))]
  const [members, [target]] = await Promise.all([
    hydrateBlockRefs(repo, workspaceId, memberIds),
    hydrateBlockRefs(repo, workspaceId, [id]),
  ])
  const memberById = new Map(members.map(member => [member.id, member]))

  return {
    target,
    workspaceId,
    total: result.total,
    filter: filter ?? null,
    grouping,
    groups: result.groups.map(group => ({
      groupId: group.groupId,
      label: group.label,
      fallback: group.fallback,
      deepLink: UUID_RE.test(group.groupId) ? deepLinkFor(workspaceId, group.groupId) : null,
      members: group.sourceIds.map(sourceId =>
        memberById.get(sourceId) ?? {
          id: sourceId,
          content: '',
          types: [],
          deepLink: deepLinkFor(workspaceId, sourceId),
        },
      ),
    })),
  }
}

// ----- page / daily-note / search -----------------------------------

const hydrateData = (data: BlockData): HydratedBlockRef => ({
  id: data.id,
  content: data.content ?? '',
  types: [...getBlockTypes(data)],
  deepLink: deepLinkFor(data.workspaceId, data.id),
})

/** The one place a `workspaceId` override becomes a usable id: trims, and
 *  refuses a blank one. Returns rather than asserting beside the value, so no
 *  consumer re-decides whether to trim and none has to be sequenced above its
 *  own `override && return override` — which whitespace passes. */
const assertedWorkspaceOverride = (override: unknown): string | undefined => {
  if (!isString(override)) return undefined
  const asserted = override.trim()
  if (asserted === '') {
    throw new Error(
      'workspaceId (--workspace) was given an empty value. It asserts which workspace to '
      + 'use, so an empty expansion must fail rather than fall back to the active one. '
      + 'Pass a real workspace id, or omit it entirely.',
    )
  }
  return asserted
}

/** Refuses a named workspace this tab has nothing to read from, instead of
 *  answering "nothing found" for it (#606). Asks whether its blocks ARE here,
 *  not whether new synced rows would apply: those differ when a key-store
 *  read fails or another tab holds a session-only plaintext confirmation.
 *  A never-opened empty workspace is refused too, and accepted: opening it
 *  writes its daily note and system pages, so the refusal's advice clears it. */
const assertReadableWorkspace = async (repo: Repo, workspaceId: string): Promise<void> => {
  if (!await getLocalWorkspace(repo, workspaceId)) {
    throw new Error(
      `Workspace ${workspaceId} is not known on this device: the local workspaces table has `
      + 'no row for it (`SELECT id, name FROM workspaces` lists the ones it has).',
    )
  }
  const anyBlock = await repo.db.getOptional('SELECT 1 FROM blocks WHERE workspace_id = ? LIMIT 1', [workspaceId])
  if (!anyBlock) {
    throw new Error(
      `Workspace ${workspaceId} has no blocks in this device's local database (one never opened `
      + 'here has none, nor does an end-to-end encrypted one whose key was not entered here). '
      + 'Open it in the app, entering its key if asked, then retry.',
    )
  }
}

/** A `workspaceId` override, once it names a workspace readable here; undefined
 *  when none was given. */
const readableWorkspaceOverride = async (repo: Repo, override: unknown): Promise<string | undefined> => {
  const asserted = assertedWorkspaceOverride(override)
  if (asserted) await assertReadableWorkspace(repo, asserted)
  return asserted
}

const commandWorkspaceId = async (repo: Repo, override: unknown): Promise<string> => {
  const asserted = await readableWorkspaceOverride(repo, override)
  if (asserted) return asserted
  if (repo.activeWorkspaceId) return repo.activeWorkspaceId
  throw new Error('No active workspace; pass workspaceId')
}

/** A raw command's block id, accepting every form an agent view prints or
 *  takes (an id, a page name, a date). An unmatched ref passes through
 *  unchanged, so the command's own not-found answer is unchanged too. */
const resolveRawBlockRef = async (repo: Repo, ref: string, override: unknown): Promise<string> => {
  const resolution = await resolveBlockRef(repo, ref, {
    workspaceId: assertedWorkspaceOverride(override) ?? repo.activeWorkspaceId,
    onMissing: 'verbatim',
  })
  return resolution.id
}

/** A raw read's target, from a ref; a named workspace must be readable and
 *  hold the block, as for the raw backlink reads. */
const resolveRawReadTarget = async (repo: Repo, ref: string, override: unknown, exactIds?: boolean): Promise<string> => {
  const id = exactIds === true ? ref : await resolveRawBlockRef(repo, ref, override)
  if (override !== undefined) await resolveBlockWorkspaceId(repo, id, override)
  return id
}

interface PageCommandResult {
  query: string
  workspaceId: string
  match: HydratedBlockRef | null
  candidates: Array<{id: string, alias: string, content: string, deepLink: string}>
}

/** Candidates are a lookup aid, not a listing: a caller picks a count
 *  inside this bound. */
const MAX_PAGE_CANDIDATES = 100

const runPageCommand = async (
  repo: Repo,
  command: KnownAgentCommand,
): Promise<PageCommandResult> => {
  const name = requireString(command.name, 'name')
  const workspaceId = await commandWorkspaceId(repo, command.workspaceId)
  const limit = Math.min(typeof command.limit === 'number' ? command.limit : 20, MAX_PAGE_CANDIDATES)

  const exact = await repo.query.aliasLookup({workspaceId, alias: name}).load() as BlockData | null
  const candidates = await repo.query.aliasMatches({workspaceId, filter: name, limit}).load()

  return {
    query: name,
    workspaceId,
    match: exact ? hydrateData(exact) : null,
    candidates: candidates.map(row => ({
      id: row.blockId,
      alias: row.alias,
      content: row.content,
      deepLink: deepLinkFor(workspaceId, row.blockId),
    })),
  }
}

interface DailyNoteCommandResult {
  input: string
  iso: string
  title: string
  workspaceId: string
  blockId: string
  exists: boolean
  deepLink: string
  block: HydratedBlockRef | null
}

const runDailyNoteCommand = async (
  repo: Repo,
  command: KnownAgentCommand,
): Promise<DailyNoteCommandResult> => {
  const input = requireString(command.date, 'date')
  const workspaceId = await commandWorkspaceId(repo, command.workspaceId)
  const parsed = parseRelativeDate(input)
  if (!parsed) {
    throw new Error(
      `Could not parse "${input}" as a date. Try today | yesterday | 2026-06-18 | "June 17th, 2026" | "next monday".`,
    )
  }

  // Daily-note ids are deterministic (uuidv5 of workspace+ISO), so the
  // id is known whether or not the note has been created yet.
  const blockId = dailyNoteBlockId(workspaceId, parsed.iso)
  const data = await repo.load(blockId)

  return {
    input,
    iso: parsed.iso,
    title: formatRoamDate(parsed.date),
    workspaceId,
    blockId,
    exists: data !== null,
    deepLink: deepLinkFor(workspaceId, blockId),
    block: data ? hydrateData(data) : null,
  }
}

interface SearchCommandResult {
  query: string
  workspaceId: string
  total: number
  results: HydratedBlockRef[]
}

const runSearchCommand = async (
  repo: Repo,
  command: KnownAgentCommand,
): Promise<SearchCommandResult> => {
  const query = requireString(command.query, 'query')
  const workspaceId = await commandWorkspaceId(repo, command.workspaceId)
  const limit = typeof command.limit === 'number' ? command.limit : 50

  // Shared merge point (searchSourcesFacet), not a direct
  // `searchByContent` call, so a contributed search source (e.g. semantic
  // search) is reachable from the agent `search` command too.
  const rows = await searchBlocksAcrossSources(repo, {workspaceId, query, limit})
  return {
    query,
    workspaceId,
    total: rows.length,
    results: rows.map(hydrateData),
  }
}

const executeArbitraryCode = async (
  code: string,
  context: AgentRuntimeContext,
  data: unknown,
) => {
  const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor as {
    new (...args: string[]): (context: AgentRuntimeContext, data: unknown) => Promise<unknown>
  }

  // Wrap user code in a nested async IIFE so its `const`/`let` get a
  // fresh block scope on every call. Without this, `const block = ...`
  // in user code would collide with the destructured `block` binding
  // exposed from ctx — the "Identifier 'block' has already been
  // declared" papercut the agent kept hitting.
  //
  // `data` is passed as a separate function arg (not via ctx) so it
  // can't collide with a `data` key the runtime context might gain
  // later. It's `undefined` when the caller didn't pass `--data` /
  // `--data-json`.
  const fn = new AsyncFunction(
    'ctx',
    'data',
    `
const {
  repo,
  db,
  runtime,
  safeMode,
  sql,
  block,
  getBlock,
  getSubtree,
  createBlock,
  updateBlock,
  moveBlock,
  deleteBlock,
  restoreBlock,
  installExtension,
  setExtensionEnabled,
  uninstallExtension,
  actions,
  renderers,
  refreshAppRuntime,
  React,
  ReactDOM,
  window,
  document,
} = ctx

return await (async () => {
${code}
})()
`,
  )

  return fn(context, data)
}

/** The app's media lanes, behind the Attachments plugin's toggle. Its renderer
 *  stands in for "the plugin is on". */
const appMedia: AgentMedia = {
  captureRefusal: runtime => runtime.read(blockRenderersFacet).media === undefined
    ? 'Enable the Attachments plugin to add media.'
    : null,
  resolve: request => getAssetResolver().resolve(request),
  capture: captureMediaFromFiles,
}

export const createAgentRuntimeContext = ({
  repo,
  runtime,
  safeMode,
  hostHealth,
  media = appMedia,
}: AgentRuntimeBridgeOptions): AgentRuntimeContext => {
  const context: AgentRuntimeContext = {
    media,
    hostHealth,
    repo,
    db: repo.db,
    runtime,
    safeMode,
    sql: (sql, params, mode, allowSyncedWrite) => runSql(repo, sql, params, mode, allowSyncedWrite),
    block: id => repo.block(id),
    getBlock: id => repo.load(id),
    // The visible outline: `get-subtree` (and the MCP `subtree` tool, and
    // agent-dispatch's prompt render) already surface each row's property BAG,
    // so emitting field/value rows too would show the same properties a second
    // time as `((fieldId))` blocks pretending to be user content. Agents that
    // genuinely want raw storage have `sql`.
    getSubtree: async rootId =>
      await repo.query.subtree({id: rootId, propertyChildren: 'none'}).load() as SubtreeRow[],
    createBlock: input => createRuntimeBlock(repo, input),
    reconcileMarkdownSubtree: input => reconcileMarkdownSubtree(repo, input),
    updateBlock: input => updateRuntimeBlock(repo, input),
    moveBlock: input => moveRuntimeBlock(repo, input),
    deleteBlock: input => deleteRuntimeBlock(repo, input),
    restoreBlock: input => restoreRuntimeBlock(repo, input),
    installExtension: input => installRuntimeExtension(repo, input, context),
    setExtensionEnabled: input => setExtensionEnabled(repo, input),
    uninstallExtension: input => uninstallRuntimeExtension(repo, input),
    auditExtension: input => auditRuntimeExtension(repo, input),
    auditProperties: input => auditRuntimeProperties(repo, input),
    runBackfill: input => runRuntimeBackfill(repo, input),
    rematerializeWorkspace: input => rematerializeRuntimeWorkspace(repo, input),
    actions: readRuntimeActions(runtime),
    renderers: runtime.read(blockRenderersFacet),
    refreshAppRuntime,
    React,
    ReactDOM,
    // Read on access, so building a context needs no DOM until a command uses one.
    get window() { return window },
    get document() { return globalThis.document },
  }

  return context
}

/** The commands placed by a name, a date or the root, which this tab looks up in
 *  the workspace it has open, and the actions, which act there. A write to a
 *  block id is refused by the transaction when the block is elsewhere. An eval
 *  is not listed: `navigate` is one, and opens the workspace a call names. */
const PLACED_IN_OPEN_WORKSPACE: ReadonlySet<string> = new Set<string>([
  'append-markdown', 'create-page', 'create-block', 'run-action', 'action', 'set-extension-enabled',
  'install-extension', 'enable-extension', 'disable-extension', 'uninstall-extension',
])

/** The bridge falls back to the most recently focused tab when none has the
 *  named workspace open, so the tab itself must refuse to place a write there. */
const assertNamedWorkspaceOpen = (repo: Repo, command: KnownAgentCommand): void => {
  if (!PLACED_IN_OPEN_WORKSPACE.has(command.type)) return
  const named = assertedWorkspaceOverride(command.workspaceId) ?? namedWorkspaceId(command)
  if (named !== undefined && named !== null && named !== repo.activeWorkspaceId) {
    throw new Error(
      `Workspace ${named} is not the one open in the app tab (${repo.activeWorkspaceId ?? 'none'}), `
      + 'and this write goes to the open one. Open that workspace in the app and retry.',
    )
  }
}

export const executeCommand = async (
  command: KnownAgentCommand,
  context: AgentRuntimeContext,
) => {
  const enabled = contributorsEnabled(context)
  const readOnly = isReadOnlyAgentCommand(command)
  assertNamedWorkspaceOpen(context.repo, command)
  if (enabled && !readOnly && command.type !== 'create-contributor') {
    if (command.contributorId !== undefined && command.contributorId !== null) {
      const id = requireString(command.contributorId, 'contributorId')
      const workspaceId = viewWorkspace(context.repo, assertedWorkspaceOverride(command.workspaceId))
      await assertContributor({get: id => context.repo.load(id)}, id, workspaceId, {allowHuman: false})
    }
    context = createAgentRuntimeContext({
      repo: context.repo.withTxContext({contributorId: command.contributorId, contributorSource: 'agent'}),
      runtime: context.runtime,
      safeMode: context.safeMode,
      hostHealth: context.hostHealth,
      media: context.media,
    })
  }
  return executeAttributedCommand(command, context)
}

const executeAttributedCommand = async (
  command: KnownAgentCommand,
  context: AgentRuntimeContext,
) => {
  switch (command.type) {
    case 'create-contributor':
      if (!contributorsEnabled(context)) throw new Error('Enable the Contributors plugin to create contributor profiles.')
      return createContributor(context.repo, viewWorkspace(context.repo, command.workspaceId), command)

    case 'list-contributors':
      return listContributors(context.repo, viewWorkspace(context.repo, command.workspaceId))
    case 'ping':
      return pingRuntime(context)

    case 'runtime-summary':
      return describeRuntimeSummary(context)

    case 'health':
      return runHealthCommand(context.repo, context.hostHealth)

    case 'describe-runtime':
      return describeRuntime(context, {
        actions: isStringArray(command.actions) ? command.actions : undefined,
        facets: isStringArray(command.facets) ? command.facets : undefined,
        guides: optionalStringArray(command.guides ?? command.guide),
        modules: optionalStringArray(command.modules),
        components: optionalStringArray(command.components),
        storage: command.storage === true,
        brief: command.brief === true,
      })

    case 'sql': {
      const sql = requireString(command.sql, 'sql')
      const mode = command.mode === undefined
        ? 'all'
        : isSqlMode(command.mode)
          ? command.mode
          : undefined

      if (!mode) {
        throw new Error('mode must be one of: all, get, optional, execute')
      }

      const allowSyncedWrite = command.allowSyncedWrite === true
      if (command.maxRows !== undefined && mode === 'all') {
        const maxRows = Math.min(command.maxRows, MAX_SQL_ROWS)
        const limited = limitedSelectSql(sql, maxRows) ?? sql
        const rows = await context.sql(limited, getParams(command.params), mode, allowSyncedWrite)
        return boundSqlRows(Array.isArray(rows) ? rows : [], maxRows)
      }
      return context.sql(sql, getParams(command.params), mode, allowSyncedWrite)
    }

    case 'get-block':
      return context.getBlock(await resolveRawReadTarget(
        context.repo,
        requireString(command.blockId ?? command.id, 'blockId'),
        command.workspaceId,
        command.exactIds,
      ))

    case 'get-subtree':
      return context.getSubtree(await resolveRawReadTarget(
        context.repo,
        requireString(command.rootId, 'rootId'),
        command.workspaceId,
        command.exactIds,
      ))

    case 'view-block':
    case 'view-outline':
    case 'view-backlinks':
    case 'view-grouped-backlinks':
    case 'view-search':
      return runViewCommand(context.repo, command, assertedWorkspaceOverride(command.workspaceId))

    case 'read-media':
      return readMedia(
        context.repo,
        viewWorkspace(context.repo, assertedWorkspaceOverride(command.workspaceId)),
        requireString(command.ref, 'ref'),
        context.media,
      )

    case 'add-media': {
      const workspaceId = viewWorkspace(context.repo, assertedWorkspaceOverride(command.workspaceId))
      const refusal = context.media.captureRefusal(context.runtime)
      if (refusal !== null) throw new Error(refusal)
      // Refused here, not left to the attribution check inside the capture's tx: by
      // then the bytes are stored, and nothing reclaims them.
      refuseUnchosenContributor(context, command)
      return addMedia(context.repo, workspaceId, context.media.capture, {
        base64: requireString(command.base64, 'base64'),
        filename: command.filename,
        mime: command.mime,
      })
    }

    case 'comments':
      requireComments(context)
      return buildCommentsView(context.repo, viewWorkspace(context.repo, assertedWorkspaceOverride(command.workspaceId)), command)

    case 'add-comment':
      requireComments(context)
      return runAddComment(context.repo, {
        targetId: await blockIdField(context.repo, requireString(command.target, 'target'), 'add-comment', command.exactIds === true),
        quote: command.quote,
        occurrence: command.occurrence,
        content: command.content,
        replacement: command.replacement,
      })

    case 'create-block':
      return context.createBlock({
        parentId: command.parentId === undefined || command.parentId === null
          ? undefined
          : requireString(command.parentId, 'parentId'),
        position: getPosition(command.position),
        data: getBlockDataInput(command),
      })

    case 'reconcile-markdown-subtree': {
      const properties = command.properties === undefined
        ? undefined
        : isRecord(command.properties)
          ? structuredClone(command.properties) as BlockProperties
          : undefined
      if (command.properties !== undefined && !properties) {
        throw new Error('properties must be an object')
      }
      return context.reconcileMarkdownSubtree({
        parentId: requireString(command.parentId, 'parentId'),
        markdown: requireString(command.markdown, 'markdown'),
        key: requireString(command.key, 'key'),
        shape: command.shape === 'block' ? 'block' : command.shape === 'outline' ? 'outline' : undefined,
        final: command.final === true,
        properties,
        undoable: command.undoable,
      })
    }

    case 'update-block': {
      const properties = command.properties === undefined
        ? undefined
        : isRecord(command.properties)
          ? structuredClone(command.properties) as BlockProperties
          : undefined

      if (command.properties !== undefined && !properties) {
        throw new Error('properties must be an object')
      }

      if (command.childIds !== undefined) {
        if (!isStringArray(command.childIds)) {
          throw new Error('childIds must be an array of strings')
        }
        throw new Error(
          'childIds replacement is no longer supported by update-block; use repo.mutate.move per child instead',
        )
      }

      return context.updateBlock({
        id: await commandBlockId(context.repo, command, 'update-block'),
        content: command.content === undefined
          ? undefined
          : requireString(command.content, 'content'),
        properties,
        replaceProperties: Boolean(command.replaceProperties),
        expectedContent: command.expectedContent === undefined
          ? undefined
          : requireString(command.expectedContent, 'expectedContent'),
        undoable: command.undoable,
      })
    }

    case 'move-block': {
      const parentId = command.parentId === null
        ? null
        : await blockIdField(context.repo, requireString(command.parentId, 'parentId'), 'move-block', command.exactIds)
      return context.moveBlock({
        id: await commandBlockId(context.repo, command, 'move-block'),
        parentId,
        position: await blockPositionField(
          context.repo, getMoveBlockPosition(command.position), 'move-block', command.exactIds,
        ),
      })
    }

    case 'delete-block':
      return context.deleteBlock({
        id: await commandBlockId(context.repo, command, 'delete-block'),
      })

    case 'restore-block':
      return context.restoreBlock({
        id: await commandBlockId(context.repo, command, 'restore-block'),
      })

    case 'append-markdown': {
      const view = await appendMarkdown(context.repo, {
        target: requireString(command.target, 'target'),
        markdown: requireString(command.markdown, 'markdown'),
        position: command.position === undefined ? undefined : getMoveBlockPosition(command.position),
        shape: command.shape === 'block' ? 'block' : command.shape === 'outline' ? 'outline' : undefined,
        exactIds: command.exactIds,
      })
      return command.format === 'json' ? view : renderAppendView(view)
    }

    case 'edit-block':
      return editBlock(context.repo, {
        id: requireString(command.id, 'id'),
        old: requireString(command.old, 'old'),
        new: requireString(command.new, 'new'),
        exactIds: command.exactIds,
      })

    case 'create-page':
      return createPage(context.repo, {
        name: command.name === undefined ? undefined : requireString(command.name, 'name'),
        date: command.date === undefined ? undefined : requireString(command.date, 'date'),
      })

    case 'recent-changes':
      return recentChanges(context.repo, {
        since: command.since,
        limit: command.limit,
        includeUser: command.includeUser === true,
      })

    case 'resolve-block-id':
      return {id: await resolveBlockId(context.repo, requireString(command.ref, 'ref'), 'resolve-block-id')}

    case 'block-history':
      return blockHistory(context.repo, {
        id: await resolveBlockId(context.repo, requireString(command.id, 'id'), 'block-history'),
        limit: command.limit,
      })

    case 'install-extension':
      return context.installExtension({
        source: requireString(command.source, 'source'),
        label: command.label === undefined
          ? undefined
          : requireString(command.label, 'label'),
        description: command.description === undefined
          ? undefined
          : requireString(command.description, 'description'),
        parentId: command.parentId === undefined
          ? undefined
          : requireString(command.parentId, 'parentId'),
        id: command.id === undefined
          ? undefined
          : requireString(command.id, 'id'),
        reload: command.reload === undefined
          ? undefined
          : Boolean(command.reload),
        verify: command.verify === undefined
          ? undefined
          : Boolean(command.verify),
        allowPresetChange: command.allowPresetChange === undefined
          ? undefined
          : Boolean(command.allowPresetChange),
      })

    case 'set-extension-enabled':
    case 'enable-extension':
    case 'disable-extension':
      return context.setExtensionEnabled({
        id: command.id === undefined ? undefined : requireString(command.id, 'id'),
        label: command.label === undefined ? undefined : requireString(command.label, 'label'),
        enabled: command.type === 'disable-extension'
          ? false
          : command.type === 'enable-extension'
            ? true
            : Boolean(command.enabled),
        sourceHash: command.sourceHash === undefined
          ? undefined
          : requireString(command.sourceHash, 'sourceHash'),
      })

    case 'uninstall-extension':
      return context.uninstallExtension({
        id: command.id === undefined ? undefined : requireString(command.id, 'id'),
        label: command.label === undefined ? undefined : requireString(command.label, 'label'),
      })

    case 'audit-extension':
      return context.auditExtension({
        id: command.id === undefined ? undefined : requireString(command.id, 'id'),
        label: command.label === undefined ? undefined : requireString(command.label, 'label'),
      })

    case 'audit-properties':
      return context.auditProperties({
        workspaceId: command.workspaceId === undefined
          ? undefined
          : requireString(command.workspaceId, 'workspaceId'),
      })

    case 'run-backfill':
      // Refused here, not left to the pass's first batch: by then the claim is
      // taken, over the workspace's record of an earlier completed run.
      refuseUnchosenContributor(context, command)
      return context.runBackfill({
        backfillId: requireString(command.backfillId, 'backfillId'),
        workspaceId: command.workspaceId === undefined
          ? undefined
          : requireString(command.workspaceId, 'workspaceId'),
      })

    case 'rematerialize-workspace':
      return context.rematerializeWorkspace({
        workspaceId: command.workspaceId === undefined
          ? undefined
          : requireString(command.workspaceId, 'workspaceId'),
        scope: command.scope === undefined
          ? undefined
          : requireString(command.scope, 'scope'),
      })

    case 'rejected-uploads':
      return listRejectedUploads(context.repo.db)

    case 'retry-rejected-upload':
      return retryRejectedUpload(context.repo.db, command.txId)

    case 'run-action':
    case 'action':
      return runRuntimeAction(command, context)

    case 'eval':
      return executeArbitraryCode(requireString(command.code, 'code'), context, command.data)

    case 'backlinks':
      return runBacklinksCommand(context.repo, command)

    case 'grouped-backlinks':
      return runGroupedBacklinksCommand(context.repo, command)

    case 'data-model':
      return dataModelGuide(typeof command.topic === 'string' ? command.topic : undefined)

    case 'page':
      return runPageCommand(context.repo, command)

    case 'daily-note':
      return runDailyNoteCommand(context.repo, command)

    case 'search':
      return runSearchCommand(context.repo, command)

    case 'watch-events':
      // Detection relocation (see watchEvents.ts): the tab hosts the
      // reactive watchers; the registering consumer long-polls the
      // bridge events channel for their settle events.
      return watchEventsRegistry.register(context.db, {
        consumer: command.consumer,
        watchers: command.watchers,
        ttlMs: command.ttlMs,
      })

    default: {
      // Exhaustive — the union covers everything; TS narrows `command`
      // to `never` here. Keep the error path defensively in case the
      // bridge's safeParse pre-validation is ever relaxed.
      const unreachable = command as {type: string}
      throw new Error(`Unknown agent runtime command: ${unreachable.type}`)
    }
  }
}
