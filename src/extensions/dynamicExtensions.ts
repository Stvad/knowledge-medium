import {
  compileForVerification,
  hashExtensionSource,
  loadApprovedExtension,
  readApproval,
  type BeforeExtensionEvaluation,
  type CompileCache,
  type ExtensionModule,
} from '@/extensions/compileExtensionModule.js'
import type {CompiledModuleCache} from '@/extensions/compiledModuleCache.js'
import {
  AppExtension,
  FacetContribution,
  isFacetContribution,
} from '@/facets/facet.js'
import {
  attachBoundary,
  getBoundary,
  isEnabled,
  type Overrides,
} from '@/facets/togglable.js'
import {
  extensionDisplayName,
  userExtensionShellToggle,
  userExtensionToggle,
} from '@/extensions/extensionToggles.js'
import { Repo } from '../data/repo'
import { BlockData } from '@/types.js'
import {definitionSeedsFacet, propertyEditorOverridesFacet, typeSeedsFacet} from '@/data/facets.js'
import {
  bindExtensionPropertySeed,
  bindExtensionPropertyOverride,
  bindExtensionTypeSeed,
} from '@/extensions/dynamicExtensionSeeds.js'

export interface ExtensionLoadErrorReporter {
  (blockId: string, error: Error): void
}

/** Device-local trust status for a block the user has enabled (intent =
 *  true) whose code is NOT currently running as-authored. Surfaced to the
 *  settings UI AND the global prompt surface (toast + status chip) so the
 *  user can act:
 *    - `needs-approval`: enabled (here or on another device) but never
 *      approved on THIS device → "Enable here" reviews + approves the live
 *      source. Nothing runs until then.
 *    - `update-available`: approved, but the live source has drifted from
 *      the approved pin → the pinned version keeps running; "Update"
 *      re-approves the live source.
 *
 *  `name` is the block's display label (from block properties, no compile) —
 *  carried on the status so a surface that only has the blockId (the global
 *  toast) can name the extension without re-walking the toggle tree. */
export type ExtensionApprovalStatus =
  {name: string; liveSource: string; liveHash: string} & (
    | {kind: 'needs-approval'}
    | {kind: 'imports-unpinned'; hasStaticUnpinnedImports: boolean}
    | {kind: 'update-available'; approvedHash: string; importsUnpinned?: boolean}
  )

export interface ExtensionApprovalStatusReporter {
  (blockId: string, status: ExtensionApprovalStatus): void
}

export interface DynamicExtensionsOptions {
  repo: Repo
  workspaceId: string
  safeMode: boolean
  /** Runtime-toggle overrides. The loader uses this to skip disabled
   *  blocks *before* compiling (so a disabled extension's top-level
   *  module code never runs) and to tag enabled extensions with the
   *  right togglable boundary so the resolver can flip them at runtime
   *  without rebuilding the dynamic subtree. Defaults to an empty
   *  map — every block resolves to disabled (`userExtensionToggle`
   *  forces `defaultEnabled: false`), so nothing compiles without an
   *  explicit `true`. */
  overrides?: Overrides
  errorReporter?: ExtensionLoadErrorReporter
  logLoadError?: ExtensionLoadErrorReporter
  beforeEvaluate?: BeforeExtensionEvaluation
  onBlockLoaded?: (blockId: string) => void
  /** Reports the device-local trust status of enabled blocks that aren't
   *  running as-authored (needs-approval / update-available) so the
   *  settings UI can offer the right action. */
  approvalStatusReporter?: ExtensionApprovalStatusReporter
  // Optional in-memory cache override for tests. Production uses the
  // module-wide singleton in compileExtensionModule.ts.
  cache?: CompileCache
  /** Device-local approval store (the trust gate). Defaults to the process
   *  singleton; tests inject an in-memory instance they pre-seed. */
  persistent?: CompiledModuleCache
  /** Verification mode (agent install `--verify`): compile the LIVE source
   *  directly and SKIP the device-local approval gate, so a brand-new
   *  block can be resolved in isolation before any approval exists. Never
   *  set on the user-facing load path. */
  verifyLiveSource?: boolean
}

/**
 * Walks the workspace for blocks of `type: 'extension'`, compiles each,
 * and returns their default exports as a single AppExtension subtree.
 *
 * Block-author authorship contract:
 *   - The block is TS/JSX. It runs through Babel (react + typescript
 *     presets) and is loaded as an ESM module via blob URL.
 *   - `module.default` must be a valid AppExtension:
 *     a FacetContribution, an array of AppExtension, an async/sync
   *     function returning AppExtension, or nullish/false.
   *   - Imports work through the page-global importmap. Importing a
   *     symbol from its real module (e.g. `import { actionsFacet } from
   *     '@/extensions/core.js'`) returns the *same* module instance the
   *     running app uses, so contribution facets match by identity.
   *   - Display metadata comes from extension block properties, not
   *     executable module code. That keeps settings rows descriptive
   *     even when a block is disabled and intentionally not compiled.
 *
 * Provenance: every contribution emitted from a block has its `source`
 * field force-prefixed with `block:<id>`. If the author supplied a
 * source, it becomes `block:<id>/<author-source>`. This makes the
 * agent-bridge `describeRuntime` payload show contribution origin
 * unambiguously.
 *
 * Two-gate enable model (issue #67):
 *   - Gate 1 — intent: the synced `overrides` map. A block the user hasn't
 *     enabled (or any block in safe mode) is skipped without compiling, so
 *     its top-level module code never runs.
 *   - Gate 2 — device-local trust: even when intent is true, a block runs
 *     only if THIS device holds an approval record, and it runs the
 *     approval's PINNED output — never the live `block.content`. So a
 *     source change synced from elsewhere can't silently execute new code:
 *       · no approval here → emit a shell + report `needs-approval`
 *         ("Enable here" reviews + approves the live source).
 *       · live source drifted from the pin → keep running the pinned
 *         version + report `update-available` ("Update" re-approves).
 *
 * Toggle integration: each running extension is wrapped in a
 * `userExtensionToggle(block)` boundary so the runtime resolver can
 * disable it without re-loading. Skipped / not-approved / broken blocks
 * emit `userExtensionShellToggle(block).of([])` so the row still appears
 * in the settings tree and stays user-recoverable.
 *
 * Failure isolation: a block whose source fails to compile or whose
 * default export is shaped wrong is reported via `errorReporter` and
 * replaced with a shell — other extensions still load.
 */
export const dynamicExtensionsExtension = (
  options: DynamicExtensionsOptions,
): AppExtension => async () => {
  const {
    repo,
    workspaceId,
    safeMode,
    overrides,
    errorReporter,
    logLoadError = logBlockLoadError,
    beforeEvaluate,
    onBlockLoaded,
    approvalStatusReporter,
    cache,
    persistent,
    verifyLiveSource,
  } = options
  const effectiveOverrides: Overrides = overrides ?? new Map()
  const reportError = (blockId: string, thrown: unknown) => {
    const error = asError(thrown)
    errorReporter?.(blockId, error)
    logLoadError(blockId, error)
  }

  // Gate 2 — device-local trust. Returns the runnable module, or null when
  // the block is enabled-by-intent but not currently runnable on this
  // device (no approval). Reports the status so the settings UI can offer
  // "Enable here" / "Update". In verify mode the approval gate is bypassed
  // and the LIVE source is compiled directly (isolated verification only).
  const resolveBlockModule = async (
    block: BlockData,
  ): Promise<ExtensionModule | null> => {
    if (verifyLiveSource) {
      return (await compileForVerification(block.content, block.id, cache)).module
    }
    const approval = await approvalReads.get(block.id)
    if (!approval) {
      approvalStatusReporter?.(block.id, {
        kind: 'needs-approval',
        name: extensionDisplayName(block),
        liveSource: block.content,
        liveHash: await hashExtensionSource(block.content),
      })
      return null
    }
    let hasStaticUnpinnedImports: boolean | undefined
    try {
      const loaded = await loadApprovedExtension(block.id, approval, cache, persistent, record => {
        hasStaticUnpinnedImports = record.hasStaticUnpinnedImports ?? false
      }, beforeEvaluate)
      return loaded.module
    } finally {
      if (approvalStatusReporter) {
        const liveHash = await hashExtensionSource(block.content)
        const revision = {name: extensionDisplayName(block), liveSource: block.content, liveHash}
        if (liveHash !== approval.sourceHash) {
          approvalStatusReporter(block.id, {
            ...revision, kind: 'update-available', approvedHash: approval.sourceHash,
            importsUnpinned: hasStaticUnpinnedImports !== undefined,
          })
        } else if (hasStaticUnpinnedImports !== undefined) {
          approvalStatusReporter(block.id, {...revision, kind: 'imports-unpinned', hasStaticUnpinnedImports})
        }
      }
    }
  }

  let extensionBlocks: BlockData[]
  try {
    extensionBlocks = await repo.query.findExtensionBlocks({workspaceId}).load()
  } catch (error) {
    console.error('Failed to query extension blocks', error)
    return []
  }

  const candidates = extensionBlocks.map(block => {
    const shell = userExtensionShellToggle(block)
    return {block, shell, runs: !safeMode && isEnabled(shell, effectiveOverrides)}
  })
  // Every approval read starts here, together: each waits only on the store.
  // Modules are still evaluated one at a time, in block order, below.
  // `readApproval` reports a failed read as no approval, so none rejects.
  const approvalReads = new Map(verifyLiveSource ? [] : candidates
    .filter(candidate => candidate.runs)
    .map(({block}) => [block.id, readApproval(block.id, persistent)]))

  const collected: AppExtension[] = []

  for (const {block, shell, runs} of candidates) {
    // Pre-compile skip — `userExtensionToggle.id` is always `block.id`
    // and `defaultEnabled` is always false, so an enabled state requires
    // an explicit `true` in the overrides map. This check is what makes
    // the toggle meaningful: if we didn't skip here, the block's
    // top-level module code would still execute before the user opted in.
    //
    // Safe mode skips the compile for every block, regardless of the
    // override state. Why this matters: the user typically lands in
    // `?safeMode` to recover from a broken extension, and the Extensions
    // settings UI is the recovery surface. Returning [] here
    // (the pre-fix behavior) would hide every extension row from the
    // toggle tree, leaving the broken extension unreachable for
    // disabling. Emitting shells makes the rows appear without running
    // any extension's top-level module code.
    // Gate 1 — intent: skip blocks the user hasn't asked to enable (and
    // every block in safe mode). Their top-level module code never runs.
    if (!runs) {
      collected.push(shell.of([]))
      continue
    }

    // Gate 2 + compile + validate are per-block-fallible; any failure (and
    // the not-approved-here case) should still emit a shell so the row
    // appears in settings and the user can act. Errors continue to flow
    // through ExtensionLoadErrorStore for status-icon rendering at the row.
    try {
      const module = await resolveBlockModule(block)
      if (module === null) {
        // Enabled by intent but not approved-and-runnable here — the status
        // reporter has the detail (needs-approval). Emit a shell so the row
        // still appears with its "Enable here" affordance.
        collected.push(shell.of([]))
        continue
      }
      const exported = module.default as AppExtension
      const handle = userExtensionToggle(block)
      const validated = validateAndPrefix(handle.of(exported), block.id, reportError, beforeEvaluate)
      onBlockLoaded?.(block.id)
      collected.push(validated ?? shell.of([]))
    } catch (error) {
      reportError(block.id, error)
      collected.push(shell.of([]))
    }
  }

  return collected
}

/**
 * Walks an AppExtension tree, validates shape, and force-prefixes every
 * FacetContribution's `source`.
 *
 * Returns a normalized AppExtension on success. For the SYNCHRONOUS shapes
 * (contribution / array) it throws on shape or bind errors so the caller's
 * per-block try/catch can attribute them to the offending block. The
 * FUNCTION shape runs later (its wrapper is invoked during whole-app
 * resolution, past that try/catch), so it must self-attribute: `errorReporter`
 * is threaded in and the deferred wrapper catches + reports its own bind
 * errors, mirroring the synchronous path. Callers that can supply attribution
 * should pass `errorReporter`.
 *
 * **Boundary preservation:** when the input array carries a togglable
 * BOUNDARY symbol (attached by `userExtensionToggle(block).of(...)`),
 * the freshly-mapped array also gets the symbol. Without this,
 * `.map()` would drop the marker, leaving the dynamic subtree
 * untoggleable by the resolver — every disable would no-op.
 */
const validateAndPrefix = (
  extension: AppExtension,
  blockId: string,
  errorReporter: (blockId: string, error: unknown) => void,
  beforeEvaluate?: BeforeExtensionEvaluation,
): AppExtension => {
  if (extension === null || extension === undefined || extension === false) {
    return null
  }

  if (Array.isArray(extension)) {
    const mapped = extension.map((child) => validateAndPrefix(child, blockId, errorReporter, beforeEvaluate))
    const boundary = getBoundary(extension)
    if (boundary) attachBoundary(mapped, boundary)
    return mapped
  }

  if (typeof extension === 'function') {
    // A function-shaped export defers binding: the wrapper runs LATER, during
    // whole-app resolution (`walkAppExtension`), AFTER `dynamicExtensionsExtension`'s
    // per-block try/catch has already returned. So a bind throw here (malformed
    // seed, hard-coded owner, cross-block reuse, or an invalid returned shape)
    // can't reach that catch. Without this local try/catch it would fall through
    // to `walkAppExtension`'s generic `catch` — logged with no blockId and no
    // `errorReporter`, so the block's contributions vanish from the settings UI
    // with no attribution. Catch + report here so the deferred path mirrors the
    // synchronous one, recovering to `null` (pruned, per the nullish grammar).
    return async (context) => {
      try {
        if (beforeEvaluate) await beforeEvaluate()
        const inner = await (extension as (
          ctx: typeof context,
        ) => AppExtension | Promise<AppExtension>)(context)
        return validateAndPrefix(inner, blockId, errorReporter, beforeEvaluate)
      } catch (error) {
        errorReporter(blockId, error)
        return null
      }
    }
  }

  if (isFacetContribution(extension)) {
    return prefixContributionSource(extension, blockId, errorReporter, beforeEvaluate)
  }

  throw new Error(
    `Extension default export has invalid shape: ${describeShape(extension)}. ` +
    `Expected a FacetContribution, an array of AppExtension, a function returning AppExtension, ` +
    `or null/undefined/false.`,
  )
}

const extensionContributionSource = (blockId: string): string => `block:${blockId}`

/** Matches only the complete block ID in `block:<id>` or `block:<id>/…`. */
export const isExtensionContribution = (source: unknown, blockId: string): boolean => {
  if (typeof source !== 'string') return false
  const prefix = extensionContributionSource(blockId)
  return source === prefix || source.startsWith(`${prefix}/`)
}

/** Prefix the contribution's `source` with `block:<id>` (composing
 *  with any author-supplied source) AND recurse into `enables` so
 *  dragged-along contributions get the same provenance treatment as
 *  the top-level export. Without the `enables` recursion, a nested
 *  contribution would bypass validateAndPrefix entirely — keeping its
 *  original source string and skipping any per-contribution
 *  validation. The resolver itself walks `enables`, so production
 *  would happily register an attributed-to-nobody contribution. */
const prefixContributionSource = (
  contribution: FacetContribution<unknown>,
  blockId: string,
  errorReporter: (blockId: string, error: unknown) => void,
  beforeEvaluate?: BeforeExtensionEvaluation,
): FacetContribution<unknown> => {
  const blockSource = extensionContributionSource(blockId)
  const composed = contribution.source
    ? `${blockSource}/${contribution.source}`
    : blockSource
  const value = contribution.facet.id === definitionSeedsFacet.id
    ? bindExtensionPropertySeed(contribution.value, blockId)
    : contribution.facet.id === typeSeedsFacet.id
    ? bindExtensionTypeSeed(contribution.value, blockId)
    : contribution.facet.id === propertyEditorOverridesFacet.id
    ? bindExtensionPropertyOverride(contribution.value, blockId)
    : contribution.value
  const result: FacetContribution<unknown> = {
    ...contribution,
    value,
    source: composed,
  }
  if (contribution.enables !== undefined) {
    result.enables = validateAndPrefix(contribution.enables, blockId, errorReporter, beforeEvaluate)
  }
  return result
}

function asError(error: unknown): Error {
  try {
    return error instanceof Error ? error : new Error(String(error))
  } catch {
    return new Error('Extension threw a value without an error message')
  }
}

const logBlockLoadError: ExtensionLoadErrorReporter = (blockId, error) => {
  console.error(`Failed to load extension block ${blockId}`, error)
}

const describeShape = (value: unknown): string => {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}
