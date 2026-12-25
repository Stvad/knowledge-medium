/**
 * Layout B observer — the driver (design doc §9.2).
 *
 * Ties the change-capture queue, the materialization core, and the
 * invalidation relocation into the running sync seam. PowerSync writes
 * downloaded rows into the raw `blocks_synced` staging table; AFTER triggers
 * append `(seq, id, op)` to `blocks_synced_changes`; this driver drains that
 * log and turns each change into the app-visible plaintext `blocks` table.
 *
 * DRAIN (race- and failure-safe, the row_events watermark pattern). Loops over
 * the queue in bounded seq-ordered windows ({@link DEFAULT_DRAIN_CHUNK}) until
 * it's empty — a large initial sync or a long observer-down backlog can queue
 * hundreds of thousands of changes, and one unbounded pass would build the whole
 * working set in memory and wrap every write in a single transaction.
 * A delivery that lands mid-drain gets a higher seq, so the window's delete can't
 * drop it — it's picked up by a later window. If any step throws, that window's
 * delete is skipped (prior committed windows survive) and the rows retry next tick.
 *
 * Drains serialize on a single promise chain, so two never overlap (duplicate
 * invalidations) and `flush()` is a real settle barrier for tests. A barrier
 * only settles as SUCCESS when the drain finished: a unit that throws or is
 * cut short by `dispose()` rejects the promise it was awaited on, because the
 * awaiters treat resolution as "the workspace is materialized" and act on it
 * irreversibly.
 *
 * `drainWorkspace` re-materializes a workspace's staged rows directly from
 * `blocks_synced` (not the queue) — for when a workspace becomes
 * materializable without a staging change: a WK paste (deferred e2ee rows) or
 * a plaintext confirmation (§8 flows call it). Because it stages nothing, the
 * queue cannot report it; `isRematerializingWorkspace` is how a reader learns
 * `blocks` is being rewritten under it.
 *
 * It is also the only thing that can re-deliver a row the drain reached and
 * could not apply — the durable gap `WORKSPACE_UNAPPLIED_SQL` counts, whose
 * queue entry is long since consumed. That is why it takes a
 * {@link RematerializeScope}: `unapplied` re-runs the drain over exactly those
 * rows, which is an operator's remedy for a refusal rather than a full pass
 * over the workspace (`Repo.rematerializeWorkspace`).
 */

import type { CycleDetectedEvent } from '@/data/api'
import type { PowerSyncDb } from '@/data/internals/commitPipeline.js'
import type { InvalidationRule } from '@/data/invalidation.js'
import { mergeChangeNotifications, type ChangeNotification } from '@/data/internals/handleStore.js'
import { cycleScanSql } from '@/data/internals/treeQueries.js'
import {
  materializeStagingRows,
  type MaterializeDeps,
  type MaterializeOutcome,
  type MaterializeTimings,
  type SyncSnapshot,
} from './materialize.js'
import {
  applySyncInvalidation,
  type SyncCache,
  type SyncInvalidationTarget,
} from './invalidate.js'
import { WORKSPACE_UNAPPLIED_IDS_SQL } from './reconcile.js'
import { createSyncGrowthAnalyzeOwer } from './analyzeOwedOnGrowth.js'
import { buildDeferredSearchIndex } from '@/data/internals/clientSchema.js'

/** Drain-throttle window (ms) — coalesces sync-burst arrivals into one batched
 *  drain. */
const DEFAULT_THROTTLE_MS = 100

/** Max queued changes materialized per drain window. Draining a large backlog in
 *  bounded, individually-committed windows (rather than one unbounded pass) keeps
 *  memory flat, makes progress durable across reloads/crashes, and lets the UI
 *  fill in as it goes: the queue is consumed per window, so an interrupted drain
 *  resumes from the last committed window instead of restarting from zero. */
const DEFAULT_DRAIN_CHUNK = 1000

/** Window size while a bulk hold is out ({@link BlocksSyncedObserver.holdBulkLoad}).
 *  A window is one write transaction, so a larger one commits less often and
 *  touches each index page once for many rows — and holds the write lock for
 *  that much longer, which is why it needs a holder vouching that nothing is
 *  waiting to write. */
const DEFAULT_BULK_DRAIN_CHUNK = 20_000

/** During a multi-window drain every window marks the handles it affects
 *  stale at once, and the re-runs of their loaders are merged and delivered
 *  after the drain's first window, then at most this often, then at the drain's
 *  end. Each delivery re-runs the live queries it matches, on the read
 *  connection the drain itself reads from; a single-window drain delivers
 *  immediately.
 *
 *  Only what subscribers SEE waits. A handle awaited through `load()` and the
 *  block cache are both current with every committed window, because writes
 *  are decided from them. */
const DEFAULT_BACKLOG_INVALIDATION_INTERVAL_MS = 10_000

/** The device's materialization backlog: staged changes the drain hasn't
 *  applied to `blocks` yet. Counts down to 0 as the drain catches up; a plain
 *  single-table COUNT(*), cheap even at a large initial-sync backlog. */
export const MATERIALIZE_QUEUE_COUNT_SQL = 'SELECT COUNT(*) AS count FROM blocks_synced_changes'

/** What one drain did and where its wall time went — the real-device
 *  counterpart of `scripts/bench/bench-materialize.ts`. One per drain that ran
 *  at least one window, whether it finished or not.
 *
 *  The stage fields sum to less than `wallMs`: the remainder is synchronous
 *  work between the stages and time yielded to the event loop. */
export interface SyncDrainStats {
  /** `queue`: deliveries drained from `blocks_synced_changes`. `workspace`: a
   *  {@link BlocksSyncedObserver.drainWorkspace} pass over staged rows. */
  readonly source: 'queue' | 'workspace'
  /** False when the drain threw or was cut short by `dispose()`. */
  readonly completed: boolean
  /** Epoch ms at which the drain ended. */
  readonly endedAtMs: number
  readonly wallMs: number
  readonly windows: number
  /** Distinct staged changes fed to the materializer, summed over windows. */
  readonly rows: number
  readonly applied: number
  readonly deferred: number
  readonly skippedStale: number
  readonly quarantined: number
  readonly deleted: number
  /** Summed {@link MaterializeTimings}. */
  readonly readMs: number
  readonly decodeMs: number
  readonly writeMs: number
  /** Cache + handle invalidation and the cycle scan. */
  readonly invalidateMs: number
  /** Around the windows: reading and consuming `blocks_synced_changes` (or a
   *  workspace pass's id read), and the ANALYZE-owed check after each one. */
  readonly bookkeepingMs: number
  /** The search index bulk windows deferred, built at the drain's end
   *  (`buildDeferredSearchIndex`): owed entries cleared — tombstones, empty
   *  rows and since-deleted rows included, so not a count of rows indexed —
   *  and the build's wall time. */
  readonly deferredIndexEntries: number
  readonly deferredIndexMs: number
}

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/** The handle store as the observer drives it: `markStale` for every window,
 *  `invalidate` when the held changes are delivered. */
export type SyncHandleStore = SyncInvalidationTarget & {
  markStale(change: ChangeNotification): void
}

export interface BlocksSyncedObserverArgs {
  readonly db: PowerSyncDb
  readonly cache: SyncCache
  readonly handleStore: SyncHandleStore
  readonly deps: MaterializeDeps
  /** Plugin invalidation rules, read fresh each drain (plugins can register
   *  after the observer starts). */
  readonly getInvalidationRules?: () => readonly InvalidationRule[]
  /** §4.7 cycle-detection telemetry. Fired (with a console.warn) when a
   *  sync-applied parent_id change closes a loop. txIdsInvolved is always
   *  empty (sync writes carry no tx_id). */
  readonly onCycleDetected?: (event: CycleDetectedEvent) => void
  readonly throttleMs?: number
  /** Max changes materialized per drain window (default {@link DEFAULT_DRAIN_CHUNK}).
   *  Tests shrink it to exercise multi-window backlogs. */
  readonly drainChunkSize?: number
  /** Window size under a bulk hold (default {@link DEFAULT_BULK_DRAIN_CHUNK}). */
  readonly bulkDrainChunkSize?: number
  /** See {@link DEFAULT_BACKLOG_INVALIDATION_INTERVAL_MS}. Tests set it. */
  readonly backlogInvalidationIntervalMs?: number
  readonly onError?: (err: unknown) => void
  /** Hears every drain that ran at least one window. A throw is reported
   *  through `onError` and changes nothing about the drain. */
  readonly onDrainStats?: (stats: SyncDrainStats) => void
}

/** Which of a workspace's staged rows a {@link BlocksSyncedObserver.drainWorkspace}
 *  pass re-materializes.
 *
 *  `unapplied` is the population {@link WORKSPACE_UNAPPLIED_IDS_SQL} names — the
 *  rows a durable-gap refusal is counting, and nothing else. `all` is every
 *  staged row of the workspace, which is what a gate-resolution rescan wants:
 *  it also re-judges rows the flag says are fine, so it is the one that can
 *  repair a row whose flag is wrong (a pre-flag legacy shadow), and the one
 *  that costs a full pass over the workspace to do it. */
export type RematerializeScope = 'all' | 'unapplied'

/** What one queue-less rematerialization pass did, summed over its windows.
 *
 *  `applied` / `deferred` / `skippedStale` / `quarantined` are per row over a
 *  distinct id set, so they sum to `scanned` MINUS any row whose staging row
 *  left between the one-shot id read and its window (that one is scanned and
 *  nothing else). `resolved` and `reflagged` are orthogonal to all of them —
 *  they count flag MOVEMENT, in either direction, by any of the drain's
 *  reasons.
 *
 *  The point of reporting `deferred` and `quarantined` separately: when a pass
 *  does NOT close the gap, these are why. Deferred means the workspace was not
 *  materializable (locked e2ee, mode unresolved, a key-store read that failed);
 *  quarantined means the row is refused as it stands: its ciphertext did not
 *  decode, its JSON is unusable, or it would cross workspaces. Neither is fixed
 *  by running the pass again. */
export interface RematerializeReport {
  readonly scope: RematerializeScope
  /** Staged rows the pass fed to the drain. */
  readonly scanned: number
  readonly applied: number
  readonly deferred: number
  readonly skippedStale: number
  readonly quarantined: number
  /** Rows whose `needs_apply` flag this pass moved from set to clear.
   *
   *  NOT the success signal for `scope: 'all'`. That scope exists for a row the
   *  flag is WRONG about — already clear, and `blocks` behind anyway — which by
   *  definition moves no flag. `applied` is the number that says it did
   *  something there; `resolved` is the one for the narrow scope. */
  readonly resolved: number
  /** Rows whose flag this pass SET: it found a row it could not apply that
   *  `blocks` does not already reflect. This is how a pass can leave the gap
   *  BIGGER than it found it — a workspace that answers `defer` re-flags rows an
   *  earlier drain had cleared. Nonzero does not by itself mean it grew: one
   *  pass can resolve and reflag different rows. Structurally 0 at scope
   *  `unapplied`, where every row in the set is flagged already. */
  readonly reflagged: number
}

/** How far a {@link BlocksSyncedObserver.drainWorkspace} pass has got: `done`
 *  of the `total` staged rows its id set holds. */
export interface RematerializeProgress {
  readonly done: number
  readonly total: number
}

export type RematerializeProgressListener = (progress: RematerializeProgress) => void

export interface BlocksSyncedObserver {
  /** Drain the pending queue once. Awaitable settle barrier (awaits every
   *  drain enqueued before it). */
  flush(): Promise<void>
  /** Re-materialize a workspace's staged rows after it becomes materializable
   *  (WK paste / plaintext confirm), as the on-open recovery rescan, or because
   *  an operator asked. Reads `blocks_synced` directly. Server-enforced
   *  `updated_at` monotonicity makes one gate correct for all of them — no
   *  separate healing mode.
   *
   *  REJECTS if the pass did not finish — see {@link startBlocksSyncedObserver}'s
   *  enqueue. `onProgress` hears nothing while the pass waits its turn on the
   *  chain, then once with `done: 0` and after every committed window. It runs
   *  inside the pass, so it must not throw: a throw rejects the pass. */
  drainWorkspace(
    workspaceId: string,
    scope: RematerializeScope,
    onProgress?: RematerializeProgressListener,
  ): Promise<RematerializeReport>
  /** Is a {@link drainWorkspace} pass for `workspaceId` outstanding (running OR
   *  queued behind another unit)? The one thing a reader cannot learn from the
   *  queue: that path rewrites `blocks` straight from `blocks_synced` and
   *  stages nothing, so `blocks_synced_changes` is empty throughout. The
   *  observer's own in-flight state, which is what `clientSchema.ts` asks for
   *  in place of proxying one of its inputs.
   *
   *  Per WORKSPACE, not device-wide: a rescan of the workspace someone just
   *  navigated away from would otherwise refuse every pass on the one they are
   *  in now, for as long as it runs. */
  isRematerializingWorkspace(workspaceId: string): boolean
  /** Treat `workspaceId`'s deliveries as a bulk load until the returned release
   *  is called: no 'create' event for the rows inserted into it
   *  (`syncBulkLoadScope`), their search indexing deferred to one build at the
   *  end of the drain (`blocks_fts_insert_deferred`), and bulk-sized windows
   *  for the whole drain, since windows are not per workspace.
   *
   *  For a gate, which renders INSTEAD of the app: with no editor or plugin
   *  mounted nothing is waiting on the write lock, and what its workspace
   *  receives meanwhile is reaching `blocks` for the first time. Neither is
   *  checked. A gate's drain can outlive the gate, and a second tab can have
   *  the app open: local writes then wait behind each bulk window, and that
   *  workspace's arrivals go unlogged whichever tab drains them. Holds nest. */
  holdBulkLoad(workspaceId: string): () => void
  /** Stop the subscription. Idempotent. */
  dispose(): void
}

interface QueueRow {
  readonly seq: number
  readonly id: string
  readonly op: 'upsert' | 'delete'
}

/** PowerSync raises this from in-flight queries when the connection closes
 *  mid-drain (tab close / signOut / test teardown). Benign — there's nobody
 *  left to materialize for. Identified by name to avoid a runtime dep on
 *  `@powersync/common`. */
const isConnectionClosedError = (err: unknown): boolean =>
  !!err && typeof err === 'object' && (err as { name?: unknown }).name === 'ConnectionClosedError'

/** Raised instead of returning when a drain is cut short by `dispose()`. An
 *  interrupted pass did not materialize the workspace, and its awaiter decides
 *  what that means — see {@link startBlocksSyncedObserver}'s enqueue.
 *
 *  Branded by `name`, like {@link isConnectionClosedError} and for the same
 *  reason: it rejects the awaiter but is never REPORTED. Teardown is expected,
 *  and the fire-and-forget drains would warn on every tab close. */
const DISPOSED_MID_DRAIN = 'ObserverDisposedError'

const disposedMidDrain = (): Error =>
  Object.assign(new Error('[blocksSyncedObserver] disposed before this drain finished'),
    { name: DISPOSED_MID_DRAIN })

const isDisposedMidDrain = (err: unknown): boolean =>
  !!err && typeof err === 'object' && (err as { name?: unknown }).name === DISPOSED_MID_DRAIN

/**
 * The §4.7 cycle-scan starting set: ids whose parent_id actually moved while
 * the row stayed live (a fresh insert or a delete can't close a loop on its
 * own; a content edit doesn't change reachability), grouped by the row's
 * current workspace.
 */
export const cycleScanCandidatesByWorkspace = (
  snapshots: ReadonlyMap<string, SyncSnapshot>,
): Map<string, string[]> => {
  const byWorkspace = new Map<string, string[]>()
  for (const [id, { before, after }] of snapshots) {
    if (!before || before.deleted) continue
    if (!after || after.deleted) continue
    if (before.parentId === after.parentId) continue
    const workspaceId = after.workspaceId
    if (!workspaceId) continue
    const list = byWorkspace.get(workspaceId)
    if (list) list.push(id)
    else byWorkspace.set(workspaceId, [id])
  }
  return byWorkspace
}

export const startBlocksSyncedObserver = (
  args: BlocksSyncedObserverArgs,
): BlocksSyncedObserver => {
  const { db, cache, handleStore, deps, getInvalidationRules, onCycleDetected } = args
  const throttleMs = args.throttleMs ?? DEFAULT_THROTTLE_MS
  const liveChunk = Math.max(1, args.drainChunkSize ?? DEFAULT_DRAIN_CHUNK)
  const bulkChunk = Math.max(1, args.bulkDrainChunkSize ?? DEFAULT_BULK_DRAIN_CHUNK)
  /** The holds out — see {@link BlocksSyncedObserver.holdBulkLoad}. One object
   *  per hold, so releasing one twice releases nothing further. */
  const bulkHolds = new Set<{readonly workspaceId: string}>()
  /** Read per window, so a hold taken or released mid-drain applies from the
   *  next one. */
  const windowSize = (): number => (bulkHolds.size > 0 ? bulkChunk : liveChunk)
  const rules = (): readonly InvalidationRule[] => getInvalidationRules?.() ?? []
  const invalidationIntervalMs =
    args.backlogInvalidationIntervalMs ?? DEFAULT_BACKLOG_INVALIDATION_INTERVAL_MS
  const onError = args.onError ?? ((err: unknown) => {
    if (!isConnectionClosedError(err)) console.warn('[blocksSyncedObserver] drain error:', err)
  })

  const oweAnalyzeOnGrowth = createSyncGrowthAnalyzeOwer(db)
  let disposed = false
  let unsubscribe: (() => void) | null = null
  let chain: Promise<void> = Promise.resolve()
  /** Outstanding {@link drainWorkspace} passes per workspace — the queue-blind
   *  path, read by the view-gap predicate on `Repo`. What the drain FAILED to
   *  apply is not tracked here: it is written to the staging row itself, in the
   *  transaction that decides it (`STAGING_NEEDS_APPLY_COLUMN`). */
  const workspaceRescans = new Map<string, number>()

  /** Handle invalidations merged since the last delivery — see
   *  {@link DEFAULT_BACKLOG_INVALIDATION_INTERVAL_MS}. */
  let heldInvalidation: ChangeNotification | null = null
  let invalidationsDeliveredAt = -Infinity
  const heldInvalidations: SyncInvalidationTarget = {
    invalidate: (change) => {
      handleStore.markStale(change)
      heldInvalidation = heldInvalidation ? mergeChangeNotifications(heldInvalidation, change) : change
    },
  }
  const deliverInvalidations = (): void => {
    const change = heldInvalidation
    if (!change) return
    heldInvalidation = null
    invalidationsDeliveredAt = performance.now()
    handleStore.invalidate(change)
  }

  /** §4.7 detection-only telemetry. One bounded, truncation-safe scan per
   *  workspace whose parent_id mutations might have closed a loop. A scan
   *  failure is reported but never aborts the drain. */
  const runCycleScan = async (snapshots: ReadonlyMap<string, SyncSnapshot>): Promise<void> => {
    if (!onCycleDetected) return
    for (const [workspaceId, ids] of cycleScanCandidatesByWorkspace(snapshots)) {
      try {
        const hits = await db.getAll<{ start_id: string }>(cycleScanSql(ids.length), ids)
        if (hits.length === 0) continue
        const startIds = hits.map(hit => hit.start_id).sort()
        console.warn(`[blocksSyncedObserver] cycleDetected ws=${workspaceId} startIds=${JSON.stringify(startIds)}`)
        onCycleDetected({ workspaceId, startIds, txIdsInvolved: [] })
      } catch (err) {
        onError(err)
      }
    }
  }

  /** Post-materialization side effects shared by every drain path: invalidate
   *  cache + handles (writing the cache via the LWW gate — see
   *  `applySyncInvalidation`), then run cycle detection. */
  const applyOutcome = async (
    outcome: MaterializeOutcome,
  ): Promise<void> => {
    applySyncInvalidation(cache, heldInvalidations, outcome.snapshots, rules())
    if (performance.now() - invalidationsDeliveredAt >= invalidationIntervalMs) deliverInvalidations()
    await runCycleScan(outcome.snapshots)
  }

  /** Could `blocks_fts_owed` hold anything this observer has not built? True
   *  at start, for a debt left by an earlier process; then only once a bulk
   *  window of its own commits. Decided here rather than by reading the table,
   *  so a drain with no bulk window pays nothing for the build. Efficiency
   *  only: an unconditional build finds nothing owed and changes no outcome. */
  let mayOweIndex = true

  /** Materialize one bounded window + run its invalidation. The shared per-window
   *  step of both drain paths (queue-driven {@link drainQueueOnce} and
   *  workspace-rescan {@link materializeWorkspace}); they differ only in where
   *  the window's ids come from and what bookkeeping follows it. */
  const applyWindow = async (
    meter: Mutable<SyncDrainStats>,
    upserted: readonly string[],
    removed: readonly string[],
  ): Promise<MaterializeOutcome> => {
    const bulkLoadWorkspaceIds = [...new Set([...bulkHolds].map(hold => hold.workspaceId))]
    const outcome = await materializeStagingRows(db, { upserted, removed }, deps, { bulkLoadWorkspaceIds })
    if (bulkLoadWorkspaceIds.length > 0) mayOweIndex = true
    // Counted as soon as the window has committed: a failure in the steps
    // below does not undo it.
    meter.windows++
    meter.rows += upserted.length + removed.length
    for (const stage of ['readMs', 'decodeMs', 'writeMs'] as const satisfies readonly (keyof MaterializeTimings)[]) {
      meter[stage] += outcome.timings[stage]
    }
    for (const count of ['applied', 'deferred', 'skippedStale', 'quarantined', 'deleted'] as const) {
      meter[count] += outcome[count].length
    }
    const materializedAt = performance.now()
    try {
      await applyOutcome(outcome)
    } finally {
      meter.invalidateMs += performance.now() - materializedAt
    }
    const invalidatedAt = performance.now()
    // Bookkeeping, not materialization: a failure here must not re-queue a window.
    await oweAnalyzeOnGrowth(outcome).catch(onError)
    meter.bookkeepingMs += performance.now() - invalidatedAt
    return outcome
  }

  /** Index what bulk windows deferred. Every drain ends with it, so a drain
   *  that resolves has left nothing owed, and one whose build throws rejects
   *  like a failed window and retries on the next flush. */
  const buildDeferredIndex = async (meter: Mutable<SyncDrainStats>): Promise<void> => {
    if (!mayOweIndex) return
    mayOweIndex = false
    const startedAt = performance.now()
    try {
      meter.deferredIndexEntries += await buildDeferredSearchIndex(db)
    } catch (err) {
      mayOweIndex = true
      throw err
    } finally {
      meter.deferredIndexMs += performance.now() - startedAt
    }
  }

  /** Run one drain under a meter and report it — on every exit, since a drain
   *  that throws or is torn down mid-backlog still did the work it measured. */
  const metered = async <T>(
    source: SyncDrainStats['source'],
    drain: (meter: Mutable<SyncDrainStats>) => Promise<T>,
  ): Promise<T> => {
    const meter: Mutable<SyncDrainStats> = {
      source, completed: false, endedAtMs: 0, wallMs: 0, windows: 0, rows: 0,
      applied: 0, deferred: 0, skippedStale: 0, quarantined: 0, deleted: 0,
      readMs: 0, decodeMs: 0, writeMs: 0, invalidateMs: 0, bookkeepingMs: 0,
      deferredIndexEntries: 0, deferredIndexMs: 0,
    }
    const startedAt = performance.now()
    // Per drain, not per observer: each drain's first window delivers at once.
    invalidationsDeliveredAt = -Infinity
    try {
      let result: T
      try {
        result = await drain(meter)
      } catch (err) {
        // The windows that committed before the failure still owe their
        // index, and a failed drain schedules no later flush to build it.
        if (!isDisposedMidDrain(err)) await buildDeferredIndex(meter).catch(onError)
        throw err
      }
      await buildDeferredIndex(meter)
      meter.completed = true
      return result
    } finally {
      // Whatever the last windows held back: their rows are committed, so the
      // queries over them are stale however the drain ended.
      try { deliverInvalidations() } catch (err) { onError(err) }
      if (meter.windows > 0 || meter.deferredIndexEntries > 0) {
        meter.wallMs = performance.now() - startedAt
        meter.endedAtMs = Date.now()
        // Guarded here rather than trusted: a throw from a `finally` would
        // replace the drain's own result or error.
        try { args.onDrainStats?.({...meter}) } catch (err) { onError(err) }
      }
    }
  }

  const drainQueueOnce = (): Promise<void> => metered('queue', async meter => {
    for (;;) {
      if (disposed) throw disposedMidDrain()
      const chunk = windowSize()
      const readAt = performance.now()
      const rows = await db.getAll<QueueRow>(
        'SELECT seq, id, op FROM blocks_synced_changes ORDER BY seq LIMIT ?',
        [chunk],
      )
      meter.bookkeepingMs += performance.now() - readAt
      if (rows.length === 0) return
      const maxSeq = rows[rows.length - 1]!.seq

      // Latest op per id within this window (rows are seq-ordered, so a later op
      // overwrites). Cross-window order holds too: windows run in seq order, so a
      // hot id's final state is set by whichever window holds its last change, and
      // re-materializing it in a later window is an idempotent LWW-gated write.
      const opById = new Map<string, 'upsert' | 'delete'>()
      for (const row of rows) opById.set(row.id, row.op)
      const upserted: string[] = []
      const removed: string[] = []
      for (const [id, op] of opById) (op === 'upsert' ? upserted : removed).push(id)

      await applyWindow(meter, upserted, removed)

      // Consume only this window. Rows appended mid-drain have seq > maxSeq and
      // survive for a later window. Done last so a throw above leaves this window
      // queued (prior committed windows are not rolled back).
      const consumeAt = performance.now()
      await db.execute('DELETE FROM blocks_synced_changes WHERE seq <= ?', [maxSeq])
      meter.bookkeepingMs += performance.now() - consumeAt

      // A short final window means the queue is drained; stop without an extra
      // empty read. (Rows arriving after this still re-trigger via onChange.)
      if (rows.length < chunk) return
    }
  })

  const materializeWorkspace = (
    workspaceId: string,
    scope: RematerializeScope,
    onProgress: RematerializeProgressListener | undefined,
  ): Promise<RematerializeReport> => metered('workspace', async meter => {
    if (disposed) throw disposedMidDrain()
    const readAt = performance.now()
    // The id set is read ONCE, before the first window. A delivery that lands
    // mid-pass is therefore not in it — correctly: that one is in the QUEUE,
    // which the queue drain owns, and picking it up here would mean a pass
    // whose end depends on the sync stream going quiet.
    const ids = (await db.getAll<{ id: string }>(
      scope === 'unapplied'
        ? WORKSPACE_UNAPPLIED_IDS_SQL
        : 'SELECT id FROM blocks_synced WHERE workspace_id = ? ORDER BY id',
      [workspaceId],
    )).map(row => row.id)
    meter.bookkeepingMs += performance.now() - readAt
    const totals = {
      applied: 0, deferred: 0, skippedStale: 0, quarantined: 0, resolved: 0, reflagged: 0,
    }
    onProgress?.({ done: 0, total: ids.length })
    // Same bounded windows as the queue drain; a re-invocation resumes because
    // already-materialized rows LWW-skip.
    for (let done = 0; done < ids.length;) {
      if (disposed) throw disposedMidDrain()
      const batch = ids.slice(done, done + windowSize())
      const outcome = await applyWindow(meter, batch, [])
      done += batch.length
      onProgress?.({ done, total: ids.length })
      totals.applied += outcome.applied.length
      totals.deferred += outcome.deferred.length
      totals.skippedStale += outcome.skippedStale.length
      totals.quarantined += outcome.quarantined.length
      totals.resolved += outcome.resolved.length
      totals.reflagged += outcome.reflagged.length
    }
    return { scope, scanned: ids.length, ...totals }
  })

  // Serialize all work on one chain so drains never overlap and flush() awaits
  // everything enqueued before it.
  //
  // The returned promise REJECTS when the unit did not finish — reporting
  // through `onError` is not enough, because callers award success to this
  // promise: the key gate opens the workspace on it, and `runReconcileRescan`
  // writes its once-per-(workspace, client) marker on it. Resolving after a
  // throw or a teardown therefore retires the recovery path for a workspace
  // that is still only partly materialized, silently and one-way — the failure
  // both of those call sites already say in comments they are guarding against
  // (km-fsxp).
  //
  // The SPINE is a separate promise that never rejects. It is what keeps a
  // failed unit from wedging every later drain, and — because it always
  // attaches a rejection handler — what makes an unawaited `flush()` safe.
  const enqueue = <T>(work: () => Promise<T>): Promise<T> => {
    const done = chain.then(async () => {
      // ONE catch for both disposal checks — the one here and the loop-top ones
      // inside the drains. Written as two paths it was asymmetric: an
      // already-running multi-window drain (the realistic tab close) reported
      // teardown through `onError` while a not-yet-started one did not.
      try {
        if (disposed) throw disposedMidDrain()
        return await work()
      } catch (err) {
        if (!isDisposedMidDrain(err)) onError(err)
        throw err
      }
    })
    chain = done.then(() => {}, () => {})
    return done
  }

  const flush = (): Promise<void> => enqueue(drainQueueOnce)
  const drainWorkspace = (
    workspaceId: string,
    // REQUIRED, though every call site but one passes 'all'. The two scopes
    // differ by three orders of magnitude on a real workspace, and a default
    // here would be the second one in the stack — `Repo.rematerializeWorkspace`
    // defaults to 'unapplied' — so a reader who learned one would have the
    // other wrong.
    scope: RematerializeScope,
    onProgress?: RematerializeProgressListener,
  ): Promise<RematerializeReport> => {
    // Counted from ENQUEUE rather than from the first window: a rescan waiting
    // its turn on the chain will still rewrite `blocks` with nothing in the
    // queue to show for it, which is the whole blindness. Decremented off the
    // promise, which settles on every exit including the disposed one, so the
    // count cannot leak; the derived promise gets its own handler because
    // `done` alone is what we hand back.
    //
    // Both scopes, not just the wide one: the narrow pass writes fewer rows,
    // not none.
    const bump = (by: number) =>
      workspaceRescans.set(workspaceId, (workspaceRescans.get(workspaceId) ?? 0) + by)
    bump(1)
    const done = enqueue(() => materializeWorkspace(workspaceId, scope, onProgress))
    void done.finally(() => bump(-1)).catch(() => {})
    return done
  }

  // Subscribe first, then drain once: the subscription catches future appends,
  // and the initial drain catches rows already queued — including any that
  // landed while the observer was down (durable queue). Both serialize, and
  // the drain is idempotent, so the overlap is harmless.
  unsubscribe = db.onChange(
    { onChange: () => { void flush() } },
    { tables: ['blocks_synced_changes'], throttleMs },
  )
  void flush()

  return {
    flush,
    drainWorkspace,
    isRematerializingWorkspace: (workspaceId: string) =>
      (workspaceRescans.get(workspaceId) ?? 0) > 0,
    holdBulkLoad(workspaceId) {
      const hold = {workspaceId}
      bulkHolds.add(hold)
      return () => { bulkHolds.delete(hold) }
    },
    dispose() {
      if (disposed) return
      disposed = true
      unsubscribe?.()
      unsubscribe = null
    },
  }
}
