import { isEqual } from 'lodash-es'
import type { BlockData } from '@/types'
import { CallbackSet } from '@/utils/callbackSet'

export const deepFreeze = <T>(value: T): T => {
  if (value === null || typeof value !== 'object') return value
  if (Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) {
    deepFreeze((value as Record<string, unknown>)[key])
  }
  return value
}

/** Caller classification for `applyIfNewer` — separates PowerSync
 *  sync-tail arrivals from query-path / `repo.load` re-reads. The two
 *  gates differ only at an EQUAL stamp (see `applyIfNewer`); the split also
 *  routes the counters, so a rejection-rate snapshot tells you which path it
 *  came from. */
export type ApplyIfNewerSource = 'sync' | 'hydrate'

/** Counter object for BlockCache write/notify activity (perf-baseline
 *  follow-up #4). One instance per BlockCache; increments inline in
 *  the hot path. Snapshot via `snapshot()` for a frozen plain-object
 *  view consumers can diff between samples. */
export class BlockCacheMetrics {
  /** Total `setSnapshot(...)` calls (every entry, every path). Includes
   *  calls reached through `applyIfNewer`. */
  setSnapshotCalls = 0
  /** `setSnapshot` calls where the incoming fingerprint matched the
   *  cached one — dedup hit, no listeners walked. */
  setSnapshotDedupHits = 0
  /** `setSnapshot` calls that actually wrote and notified. */
  setSnapshotDedupMisses = 0
  /** `applyIfNewer(_, 'sync')` calls — materialized rows judged on stamps.
   *  A row taken as the answer to a local write is not one (`applySyncArrival`). */
  applyIfNewerSyncCalls = 0
  /** `applyIfNewer(_, 'sync')` rejections (incoming `updatedAt <`
   *  cached): see `applyIfNewer` for what causes one. */
  applyIfNewerSyncRejected = 0
  /** Sync arrivals for a row the cache neither held nor watched, left out of
   *  the cache (`applySyncArrival`). */
  syncArrivalsUncached = 0
  /** `applyIfNewer(_, 'hydrate')` calls — rows re-read from SQL by
   *  kernel queries (`hydrateRows`) or `repo.load` paths. */
  applyIfNewerHydrateCalls = 0
  /** `applyIfNewer(_, 'hydrate')` rejections. High counts are
   *  expected — every cached row re-read during a query resolves to
   *  a reject — and are essentially free (Map.get + comparison). */
  applyIfNewerHydrateRejected = 0
  /** Total internal `notify(id)` invocations across all paths
   *  (setSnapshot writes, deleteSnapshot, markMissing, clearMissing).
   *  Counts the call, not the per-listener fan-out. */
  notifies = 0

  reset(): void {
    this.setSnapshotCalls = 0
    this.setSnapshotDedupHits = 0
    this.setSnapshotDedupMisses = 0
    this.applyIfNewerSyncCalls = 0
    this.applyIfNewerSyncRejected = 0
    this.syncArrivalsUncached = 0
    this.applyIfNewerHydrateCalls = 0
    this.applyIfNewerHydrateRejected = 0
    this.notifies = 0
  }

  /** Frozen plain-object snapshot — safe to keep as a baseline for
   *  diffing between samples. */
  snapshot(): Readonly<Record<string, number>> {
    return Object.freeze({
      setSnapshotCalls: this.setSnapshotCalls,
      setSnapshotDedupHits: this.setSnapshotDedupHits,
      setSnapshotDedupMisses: this.setSnapshotDedupMisses,
      applyIfNewerSyncCalls: this.applyIfNewerSyncCalls,
      applyIfNewerSyncRejected: this.applyIfNewerSyncRejected,
      syncArrivalsUncached: this.syncArrivalsUncached,
      applyIfNewerHydrateCalls: this.applyIfNewerHydrateCalls,
      applyIfNewerHydrateRejected: this.applyIfNewerHydrateRejected,
      notifies: this.notifies,
    })
  }
}

/** The cache writes of one SQL read: see `BlockCache.openReadFence`. */
export interface ReadFence {
  hydrate(row: BlockData): void
  markMissing(id: string): void
  close(): void
}

/** In-memory mirror of the per-row state of `blocks`. Holds:
 *
 *    - per-id BlockData snapshots (with subscriber list)
 *    - confirmed-missing markers (for the Block facade's loaded/missing
 *      distinction per spec §5.2)
 *
 *  Collection state (children, subtree, ancestors, backlinks) is NOT
 *  cached here — it lives on `LoaderHandle`s registered with the
 *  `HandleStore`, which is the single home for collection caching +
 *  invalidation. Imperative callers that want children read from the
 *  `repo.children(id)` / `repo.childIds(id)` handles, not from this
 *  class. */
export class BlockCache {
  private readonly snapshots = new Map<string, BlockData>()
  private readonly listeners = new Map<string, CallbackSet<[]>>()
  /** Confirmed-missing markers — ids the loader looked up and the row
   *  did not exist (or was soft-deleted). Lets the Block facade
   *  distinguish "not loaded yet" (peek → undefined) from "confirmed
   *  missing" (peek → null) per spec §5.2. Cleared on setSnapshot
   *  (the row exists now). */
  private readonly missingIds = new Set<string>()
  /** Per open `ReadFence`, the latest write from outside a read since it
   *  opened, by id (`recordWrite`). */
  private readonly openReads = new Set<Map<string, BlockData | null>>()
  /** Mutable counters for cache write/notify activity. Increments
   *  inline in the hot path; consumers snapshot via `metrics.snapshot()`
   *  through `repo.metrics()`. */
  readonly metrics = new BlockCacheMetrics()

  getSnapshot(id: string): BlockData | undefined {
    return this.snapshots.get(id)
  }

  hasSnapshot(id: string): boolean {
    return this.snapshots.has(id)
  }

  requireSnapshot(id: string): BlockData {
    const snapshot = this.snapshots.get(id)
    if (!snapshot) {
      throw new Error(`Block is not loaded yet: ${id}`)
    }
    return snapshot
  }

  /** Unconditional snapshot write. Used by the local commit pipeline,
   *  whose write IS the latest authoritative state for the row. Returns
   *  true if listeners were notified (i.e. the snapshot actually
   *  changed by value). */
  setSnapshot(snapshot: BlockData): boolean {
    this.metrics.setSnapshotCalls++
    const existing = this.snapshots.get(snapshot.id)

    // Deep-equal (not JSON.stringify): short-circuits on the first differing
    // field instead of serializing the whole block, and is insensitive to
    // property key order, so a reorder-only write is correctly a no-op. It can
    // diverge from string-equality both ways — a key reorder dedups where
    // stringify would notify, an explicit `undefined`-valued key notifies where
    // stringify would dedup — but neither can DROP a notify for a real change,
    // which is the only unsafe direction.
    if (existing && isEqual(existing, snapshot)) {
      this.metrics.setSnapshotDedupHits++
      return false
    }

    this.metrics.setSnapshotDedupMisses++
    this.snapshots.set(snapshot.id, deepFreeze(snapshot))
    // Row is now known-present — clear any prior confirmed-missing state.
    this.missingIds.delete(snapshot.id)
    this.notify(snapshot.id)
    return true
  }

  /** LWW-gated snapshot write, for a row read back from SQLite rather than
   *  committed locally. Used by:
   *
   *    - `applySyncArrival` (`source: 'sync'`) for a materialized row the
   *      cache holds or watches, and
   *    - `Repo.hydrateRows` / `repo.load` (`source: 'hydrate'`) for
   *      kernel queries re-reading rows from SQL.
   *
   *  Both reject a STRICTLY OLDER `updatedAt` than the cached one: a workspace
   *  rescan can put an old staged row over an acknowledged edit, a local commit
   *  can land between the drain's transaction and its cache write, and a query
   *  that read SQL before a commit can land after it.
   *
   *  They differ at an EQUAL stamp. 'sync' accepts it: the drain writes a row
   *  only when it differs from the one on disk, so an equal-stamp delivery is a
   *  peer's write that landed on a stamp this device already held (#1163).
   *  Rejecting it would leave every open view on the pre-merge row until
   *  reload, and a read-modify-write from that view would ship the stale value
   *  back to the server. 'hydrate' rejects it: a read that started before the
   *  drain rewrote a row at an unchanged stamp carries the pre-rewrite row, and
   *  accepting it would undo the rewrite in memory. An identical snapshot
   *  dedups to a no-op in `setSnapshot` either way. */
  applyIfNewer(snapshot: BlockData, source: ApplyIfNewerSource): boolean {
    if (source === 'sync') this.metrics.applyIfNewerSyncCalls++
    else this.metrics.applyIfNewerHydrateCalls++
    const existing = this.snapshots.get(snapshot.id)
    const stale = existing !== undefined && (
      source === 'sync'
        ? snapshot.updatedAt < existing.updatedAt
        : snapshot.updatedAt <= existing.updatedAt
    )
    if (stale) {
      if (source === 'sync') this.metrics.applyIfNewerSyncRejected++
      else this.metrics.applyIfNewerHydrateRejected++
      return false
    }
    return this.setSnapshot(snapshot)
  }

  /** Reflect one sync-applied row (`after`, or null for a removal) into the
   *  cache. Returns whether readers must be told the row changed.
   *
   *  A row the cache neither holds, has confirmed missing, nor has a
   *  subscriber for is NOT written: the cache starts empty on every launch,
   *  so every reader already loads an uncached row from SQL, and writing it
   *  would leave a first sync's whole workspace on the heap. It still returns
   *  true — collection handles over it must be invalidated. A removal always
   *  marks the id missing: a lean childIds handle can hold its membership
   *  without the row ever being cached.
   *
   *  `answeredStamp` is the stamp of the local version `after` replaces even if
   *  it is older, when the caller knows it does
   *  (`SyncSnapshot.answersLocalWrites`). A cache at another stamp goes by LWW:
   *  usually a local commit landed since the drain read that version, and every
   *  commit advances the stamp. Accepted: a workspace rescan that put a third
   *  version on disk in between leaves the cache stale until reload. */
  applySyncArrival(id: string, after: BlockData | null, answeredStamp?: number): boolean {
    this.recordWrite(id, after)
    if (after === null) return this.markMissing(id)
    if (answeredStamp !== undefined && this.snapshots.get(id)?.updatedAt === answeredStamp) {
      return this.setSnapshot(after)
    }
    if (this.snapshots.has(id) || this.missingIds.has(id) || this.listeners.has(id)) {
      return this.applyIfNewer(after, 'sync')
    }
    this.metrics.syncArrivalsUncached++
    return true
  }

  /** A local commit's write: `after` is the latest state of the row. */
  applyLocalWrite(id: string, after: BlockData | null): void {
    this.recordWrite(id, after)
    if (after === null) this.markMissing(id)
    else this.setSnapshot(after)
  }

  /** A repair that rewrote a row without changing its `updatedAt`, which the
   *  LWW gate would reject. Refreshes only a cached snapshot, and never one
   *  newer than `after` (the cache can be ahead of disk between a sync ack
   *  and its echo). */
  applyRepair(after: BlockData): void {
    this.recordWrite(after.id, after)
    const cached = this.snapshots.get(after.id)
    if (cached !== undefined && cached.updatedAt <= after.updatedAt) this.setSnapshot(after)
  }

  /** Every cache write from outside a read goes through here, so an open
   *  read writes the newest of them in place of its own older copy. */
  private recordWrite(id: string, after: BlockData | null): void {
    for (const writes of this.openReads) writes.set(id, after)
  }

  /** Open before a SQL read whose rows will be written to the cache, write
   *  them through it, close it after. The read's copy of a row written from
   *  outside a read in between (`recordWrite`) may predate that write, which
   *  may have left the slot cold (`applySyncArrival`), so the fence writes
   *  the newest such write instead — a load still leaves every row it read in
   *  the cache.
   *
   *  Holds each write until `close`: a read that never settles would hold
   *  every later one. No in-tree resolve waits on anything but SQL. */
  openReadFence(): ReadFence {
    const writes = new Map<string, BlockData | null>()
    this.openReads.add(writes)
    const replayWrite = (id: string): boolean => {
      if (!writes.has(id)) return false
      const after = writes.get(id)!
      if (after === null) this.markMissing(id)
      else this.applyIfNewer(after, 'sync')
      return true
    }
    return {
      hydrate: row => { if (!replayWrite(row.id)) this.applyIfNewer(row, 'hydrate') },
      markMissing: id => { if (!replayWrite(id)) this.markMissing(id) },
      close: () => { this.openReads.delete(writes) },
    }
  }

  /** Fences opened and not yet closed. */
  get openReadFences(): number {
    return this.openReads.size
  }

  deleteSnapshot(id: string): boolean {
    if (!this.snapshots.delete(id)) return false

    this.notify(id)
    return true
  }

  subscribe(id: string, listener: () => void): () => void {
    let listeners = this.listeners.get(id)
    if (!listeners) {
      listeners = new CallbackSet(`BlockCache[${id}]`)
      this.listeners.set(id, listeners)
    }
    const off = listeners.add(listener)
    return () => {
      off()
      // Drop the per-id slot once empty so the outer Map doesn't
      // bloat with idle subscriber buckets. Identity-guarded so a
      // double-unsubscribe can't evict a fresh bucket that a
      // re-subscribe installed for the same id in between.
      if (listeners.size === 0 && this.listeners.get(id) === listeners) {
        this.listeners.delete(id)
      }
    }
  }

  trackedIds(): Set<string> {
    return new Set(this.listeners.keys())
  }

  private notify(id: string): void {
    this.metrics.notifies++
    this.listeners.get(id)?.notify()
  }

  // ──── Confirmed-missing markers ────

  /** Mark `id` as confirmed-missing — `repo.load` looked it up and the
   *  row didn't exist (or was soft-deleted). Block.peek will return
   *  null instead of undefined; Block.data will throw
   *  BlockNotFoundError instead of BlockNotLoadedError.
   *  Notifies subscribers on the first transition into missing — a
   *  subscribed Block facade re-renders when its row is confirmed
   *  gone. Repeat calls (already missing) are no-ops to avoid
   *  spurious re-renders.
   *
   *  Also drops any cached snapshot for this id. Block.peek/data,
   *  status(), and repo.exists all consult the snapshot map first; if
   *  a stale snapshot remained behind a freshly-set missing marker,
   *  the facade would keep returning the old row state and never
   *  observe the deletion. Notifies once even when both sides changed
   *  — subscribers don't care which transition fired, only that they
   *  should re-read. */
  markMissing(id: string): boolean {
    const hadMarker = this.missingIds.has(id)
    const hadSnapshot = this.snapshots.delete(id)
    if (hadMarker && !hadSnapshot) return false
    this.missingIds.add(id)
    this.notify(id)
    return true
  }

  /** True iff `id` was previously confirmed-missing AND no snapshot
   *  has since arrived. */
  isMissing(id: string): boolean {
    return this.missingIds.has(id)
  }

  /** Clear the confirmed-missing marker — used by tests or by the
   *  row_events tail when a sync-applied insert means we should re-check.
   *  Notifies subscribers if the marker was actually cleared so the
   *  facade exits the "confirmed-missing" branch on its next read.
   *  (setSnapshot also clears the marker, but it always notifies
   *  on its own as part of the snapshot-update path.) */
  clearMissing(id: string): boolean {
    if (!this.missingIds.delete(id)) return false
    this.notify(id)
    return true
  }
}
