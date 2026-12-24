import type React from 'react'
import type ReactDOM from 'react-dom'
import type { Block } from '@/data/block'
import type { OperatorBackfillResult, Repo, WorkspaceRematerialization } from '@/data/repo'
import type { PropertyCellBackfillProgress } from '@/data/internals/propertyCellBackfill'
import type { BlockData, SubtreeRow } from '@/data/api'
import type { FacetRuntime } from '@/facets/facet.js'
import type { blockRenderersFacet } from '@/extensions/core.js'
import type { ActionConfig } from '@/shortcuts/types.js'
import type { BlockProperties } from '@/types.js'
import type { refreshAppRuntime } from '@/facets/runtimeEvents.js'
import type { MediaLanes } from '@/plugins/attachments/mediaLanes.js'
import type { GrainWarning, TypeAuditSummary } from './grainAudit.ts'
import type { PropertyRegistrationAudit } from './propertyRegistrationAudit.ts'

export type SqlMode = 'all' | 'get' | 'optional' | 'execute'
export type BlockPosition = 'first' | 'last' | number

export interface AgentRuntimeCommand {
  commandId: string
  type: string
  [key: string]: unknown
}

export interface CreateBlockInput {
  parentId?: string
  position?: BlockPosition
  data?: Partial<BlockData>
  content?: string
  properties?: BlockProperties
}

export interface UpdateBlockInput {
  id: string
  content?: string
  properties?: BlockProperties
  replaceProperties?: boolean
  /** Compare-and-set: refuse the whole update unless the block's content is
   *  still exactly this, checked inside the writing transaction. */
  expectedContent?: string
  /** False: keep this write off the user's undo stack (`agentTxOptions`). */
  undoable?: boolean
}

export type MoveBlockPosition =
  | {kind: 'first'}
  | {kind: 'last'}
  | {kind: 'before'; siblingId: string}
  | {kind: 'after'; siblingId: string}

export interface MoveBlockInput {
  id: string
  parentId: string | null
  position: MoveBlockPosition
}

export interface DeleteBlockInput {
  id: string
}

export interface DeleteBlockResult {
  id: string
  deleted: true
}

export interface RestoreBlockInput {
  id: string
}

export interface ReconcileMarkdownSubtreeInput {
  /** Parent the reconciled subtree lives under (its tagged children). */
  parentId: string
  /** Markdown parsed with the app paste parser into the target tree. */
  markdown: string
  /** Per-subtree identity: every block of this subtree is tagged with it,
   *  and only blocks carrying it are reconciled. Idempotent by this key —
   *  a re-send with the same markdown lands the same tree. */
  key: string
  /** `'block'` keeps the whole markdown as ONE block (no outline split);
   *  `'outline'` (default) splits along the markdown outline. */
  shape?: 'outline' | 'block'
  /** The last reconcile of a stream — lets trailing tagged blocks with no
   *  parsed counterpart be pruned (a mid-stream tick must not prune the
   *  not-yet-restreamed tail). */
  final?: boolean
  /** Applied (merged) to every created block alongside the subtree key. */
  properties?: BlockProperties
  /** False: keep this write off the user's undo stack (`agentTxOptions`). */
  undoable?: boolean
}

export interface ReconcileMarkdownSubtreeResult {
  /** Every created/reused block id, in pre-order. */
  ids: string[]
  /** The top-level block ids (direct children of `parentId`). */
  rootIds: string[]
}

export interface InstallExtensionInput {
  source: string
  label?: string
  /** Optional human-readable description shown in Extensions settings.
   *  Written to `extension:description` on the block. */
  description?: string
  parentId?: string
  id?: string
  reload?: boolean
  /** Execute the source in isolation and report what it contributes. Also the
   *  way to run the preset-identity check against a block this device has not
   *  approved: an install that makes nothing live does not evaluate the source
   *  on its own. */
  verify?: boolean
  /** Install anyway when a value preset this extension registers would re-type
   *  values already stored under its id. See `presetIdentity.ts` — the refusal
   *  names what moved and how many cells are stored under it, and this is the
   *  caller saying those values are disposable. */
  allowPresetChange?: boolean
}

export type {PresetIdentityConflict} from './presetIdentity.ts'
import type {PresetIdentityConflict} from './presetIdentity.ts'

export interface ExtensionVerificationError {
  blockId: string
  message: string
  name?: string
}

export interface ExtensionLintWarning {
  rule: string
  message: string
  catalogPattern: string
  example?: string
}

export interface ExtensionVerificationResult {
  ok: boolean
  errors: ExtensionVerificationError[]
  actions: Array<{
    id: string
    description: string
    context: string
  }>
  facets: Array<{
    id: string
    contributionCount: number
  }>
  /** Ids of the facet contributions this specific extension owns —
   *  useful when an extension's verify lists facets/actions inherited
   *  from other extensions and the agent needs to confirm what this
   *  install actually added. Errors above include any structural
   *  problems found in these contributions (e.g. a renderer whose
   *  `renderer` field is not a function). */
  contributions: {
    renderers: string[]
    appMounts: string[]
    appEffects: string[]
  }
  /** Source-level lint warnings — anti-patterns the agent is likely
   *  to fall into when not reading the authoring catalog carefully
   *  (e.g. storing config in localStorage instead of a prefs block).
   *  Advisory, not blocking: `ok` reflects only structural errors. */
  warnings?: ExtensionLintWarning[]
}

export interface InstallExtensionResult {
  id: string
  /** SHA-256 of the source this install was given: what `enable-extension`
   *  takes to approve exactly that source. */
  sourceHash: string
  inserted: boolean
  label: string | null
  reloaded?: boolean
  /** This device has approved the source that is now stored. */
  approved?: boolean
  /** The synced enable intent is on. */
  enabled?: boolean
  /** Both gates pass — the code is actually live on this device. An install
   *  reporting `running: false` stored source that nothing is executing, so
   *  nothing it declares (types, properties, renderers) is registered yet,
   *  and writes that depend on those schemas will land raw. */
  running?: boolean
  /** What to do about `running: false`. */
  hint?: string
  /** Value preset ids whose effective codec this install changes — one it
   *  registers differently, or one it stops registering. Present when the
   *  install went ahead anyway: either `allowPresetChange` let it through — so
   *  the override records what it overrode — or the block does not pass both
   *  loader gates here, so nothing it registers runs and the conflict is a fact
   *  about a future enable rather than a re-typing this command performs.
   *  Absent when no conflict was found, when the source was never executed to
   *  look (see `verify`), and when it was executed but a gate's own store could
   *  not be read — `--allow-preset-change` then buys a SKIPPED check, so absent
   *  is not "no conflict" there. */
  presetChanges?: PresetIdentityConflict[]
  /** Present when `--verify` asked for it, and ALSO when the candidate was
   *  resolved and failed to load — an install that stores source nothing can
   *  run says so rather than reporting success. */
  verification?: ExtensionVerificationResult
}

export interface SetExtensionEnabledInput {
  /** Extension block id. Either `id` or `label` is required. */
  id?: string
  /** Extension alias (the label passed at install time). */
  label?: string
  enabled: boolean
  /** SHA-256 of the source the caller means to run here. Required to enable
   *  source this device has not approved yet. */
  sourceHash?: string
}

export interface SetExtensionEnabledResult {
  id: string
  label: string | null
  enabled: boolean
  /** Whether the override map actually changed. False when the extension
   *  was already in the requested state. */
  changed: boolean
  /** The source this device now has approved. Absent on a disable. */
  sourceHash?: string
}

export interface UninstallExtensionInput {
  /** Extension block id. Either `id` or `label` is required. */
  id?: string
  /** Extension alias (the label passed at install time). */
  label?: string
}

export interface UninstallExtensionResult {
  id: string
  label: string | null
  /** True when the block was newly soft-deleted by this call. False when
   *  the extension wasn't found or was already deleted. */
  removed: boolean
}

export interface AuditExtensionInput {
  /** Extension block id. Either `id` or `label` is required. */
  id?: string
  /** Extension alias (the label passed at install time). */
  label?: string
}

export interface AuditExtensionResult {
  id: string
  label: string | null
  approved: boolean
  enabled: boolean
  running: boolean
  /** Per declared type: how many blocks carry it, and whether the scan
   *  limit truncated the read. */
  types: TypeAuditSummary[]
  blocksScanned: number
  /** Declared types no block carries — a renamed type, or a write path
   *  that was never finished. */
  unusedTypes: string[]
  /** Grain findings against the STORED values. */
  warnings: GrainWarning[]
  /** Declaration-level findings against the source, same set the install
   *  verify reports. */
  lint: ExtensionLintWarning[]
}

export interface RunBackfillInput {
  backfillId: string
  workspaceId?: string
}

/** Present when the pass that ran reports per-run detail. The properties
 *  migration does: how much it swept, and every block whose legacy cell value
 *  its codec rejected — which an operator has to see, since those keys stay
 *  cell-only until the values are repaired and the pass re-run.
 *
 *  Declared off the pass's own progress type rather than re-listed: a
 *  hand-written copy falls behind it silently, and the fields it drifts on —
 *  the exact failure count, the values that could not be migrated — are the
 *  ones the operator acts on. */
export type RunBackfillResult =
  OperatorBackfillResult
  & {backfillId: string; workspaceId: string}
  & Partial<PropertyCellBackfillProgress>

export interface RematerializeWorkspaceInput {
  /** Workspace to re-materialize. Defaults to, and must be, the ACTIVE one —
   *  the pass rebuilds this client's view of the workspace it has open, so the
   *  option is an assertion against running it on the wrong graph. */
  workspaceId?: string
  /** `'unapplied'` (default) re-delivers exactly the rows the durable refusal
   *  counts; `'all'` re-judges every staged row of the workspace. Validated
   *  kernel-side, so it stays a plain string on the wire. */
  scope?: string
}

export interface AuditPropertiesInput {
  /** Workspace to audit. Defaults to, and in practice must be, the ACTIVE
   *  one: classification runs on `repo.propertyDefinitions`, which is the
   *  active workspace's registry only. (The resolver itself would also serve
   *  the immediately-previous workspace, but that snapshot isn't reachable
   *  through a public getter, so the audit doesn't claim to cover it.)
   *  Anything else is refused rather than answered with a report that calls
   *  every key unregistered.
   *  Useful as an assertion when a script must not audit the wrong graph. */
  workspaceId?: string
}

/** Where `read-media` and `add-media` get bytes and store them: the app's own lanes
 *  in a tab, or the lanes a headless host owns. */
export interface AgentMedia {
  /** Why `add-media` is unavailable in this runtime, or null. */
  captureRefusal(runtime: FacetRuntime): string | null
  resolve: MediaLanes['resolver']['resolve']
  capture: MediaLanes['capture']
}

export interface AgentRuntimeContext {
  media: AgentMedia
  hostHealth?: () => Readonly<Record<string, unknown>> | Promise<Readonly<Record<string, unknown>>>
  repo: Repo
  db: Repo['db']
  runtime: FacetRuntime
  safeMode: boolean
  /** `allowSyncedWrite` overrides the raw-write-to-synced-table refusal
   *  (see `assertSyncedTableWriteAllowed` in commands.ts) — leave it unset
   *  for the normal, guarded path. */
  sql: (sql: string, params?: unknown[], mode?: SqlMode, allowSyncedWrite?: boolean) => Promise<unknown>
  block: (id: string) => Block
  getBlock: (id: string) => Promise<BlockData | null>
  getSubtree: (rootId: string) => Promise<SubtreeRow[]>
  createBlock: (input?: CreateBlockInput) => Promise<BlockData | null>
  reconcileMarkdownSubtree: (input: ReconcileMarkdownSubtreeInput) => Promise<ReconcileMarkdownSubtreeResult>
  updateBlock: (input: UpdateBlockInput) => Promise<BlockData | null>
  moveBlock: (input: MoveBlockInput) => Promise<BlockData | null>
  deleteBlock: (input: DeleteBlockInput) => Promise<DeleteBlockResult>
  restoreBlock: (input: RestoreBlockInput) => Promise<BlockData | null>
  installExtension: (input: InstallExtensionInput) => Promise<InstallExtensionResult>
  setExtensionEnabled: (input: SetExtensionEnabledInput) => Promise<SetExtensionEnabledResult>
  uninstallExtension: (input: UninstallExtensionInput) => Promise<UninstallExtensionResult>
  auditExtension: (input: AuditExtensionInput) => Promise<AuditExtensionResult>
  auditProperties: (input: AuditPropertiesInput) => Promise<PropertyRegistrationAudit>
  runBackfill: (input: RunBackfillInput) => Promise<RunBackfillResult>
  rematerializeWorkspace: (input: RematerializeWorkspaceInput) => Promise<WorkspaceRematerialization>
  actions: readonly ActionConfig[]
  renderers: ReturnType<typeof blockRenderersFacet.empty>
  refreshAppRuntime: typeof refreshAppRuntime
  React: typeof React
  ReactDOM: typeof ReactDOM
  window: Window
  document: Document
}

export interface AgentRuntimeBridgeOptions {
  /** Defaults to the app's media lanes. */
  media?: AgentMedia
  hostHealth?: AgentRuntimeContext['hostHealth']
  repo: Repo
  runtime: FacetRuntime
  safeMode: boolean
}
