// @vitest-environment node
/**
 * Layout B observer driver (design doc §9.2, D-2c) — end-to-end against a real
 * `@powersync/node` DB: staging write → capture trigger → queue → drain →
 * materialize → invalidate, plus the drain's race/failure/restart robustness.
 */

import { describe, expect, it, vi } from 'vitest'
import type { GetMaterializability, Materializability } from './materialize.js'
import { encodeForWire, type GetCek } from '@/sync/transform.js'
import { generateWorkspaceKeyBytes, importWorkspaceKey } from '@/sync/crypto/workspaceKey.js'
import { TYPED_BLOCKS_TYPE_CHANNEL, type InvalidationRule } from '@/data/invalidation'
import { setDevAssertionsEnabled } from '@/data/internals/devAssertions'
import { kernelInvalidationRule } from '@/data/internals/kernelInvalidation'
import type { BlockData, CycleDetectedEvent } from '@/data/api'
import {
  INSERT_BLOCK_SQL, constMat, drainStagingWindowOnce, noKey, stagingCiphertextParams, setupObserverTestDb,
} from './test/harness.js'
import type { SyncDrainStats } from './observer.js'
import { BLOCKS_SYNCED_RAW_TABLE, blockToRowParams, blockToSyncedRowParams } from '@/data/blockSchema'
import { buildDeferredSearchIndex, syncBulkLoadScope } from '@/data/internals/clientSchema'
import { initializeClientDatabase } from '@/data/internals/initializeClientDatabase'
import { resetTestDb } from '@/data/test/createTestDb'
import { DEFERRED_SEARCH_INDEX_GAP_REASON, stagedViewGapReason } from './reconcile.js'

const data = (o: Partial<BlockData> = {}): BlockData => ({
  id: 'b1', workspaceId: 'ws-plain', parentId: null, orderKey: 'a0', content: 'hello',
  properties: {}, references: [], createdAt: 1, updatedAt: 1, userUpdatedAt: 1, createdBy: 'u',
  updatedBy: 'u', deleted: false, ...o,
})

const { env, start, seedLocalBlock, stageRow: put, deleteStagingRow: del, blocks, queueLen } =
  setupObserverTestDb()

const e2eeStaging = async (plain: BlockData): Promise<{ getCek: GetCek; params: unknown[] }> => {
  const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
  const getCek: GetCek = async () => key
  const wire = await encodeForWire(
    {
      id: plain.id, workspace_id: plain.workspaceId,
      content: plain.content,
      properties_json: JSON.stringify(plain.properties),
      references_json: JSON.stringify(plain.references),
    },
    'e2ee', getCek,
  )
  return { getCek, params: stagingCiphertextParams(plain, wire) }
}

/** Ids of `workspaceId`'s staging rows the drain has not resolved — the durable
 *  gap `WORKSPACE_UNAPPLIED_SQL` counts, read directly. */
const unapplied = async (workspaceId: string): Promise<string[]> =>
  (await env.db.getAll<{ id: string }>(
    'SELECT id FROM blocks_synced WHERE workspace_id = ? AND needs_apply = 1 ORDER BY id',
    [workspaceId],
  )).map(row => row.id)

/** One statement in a sync-applied transaction (source NULL) carrying `scope`,
 *  as an observer window writes — `syncBulkLoadScope` for a bulk one. */
const writeAsSync = (scope: string | null, sql: string, params: unknown[] = []) =>
  env.db.writeTransaction(async (tx) => {
    await tx.execute('UPDATE tx_context SET source = NULL, scope = ? WHERE id = 1', [scope])
    await tx.execute(sql, params)
    await tx.execute('UPDATE tx_context SET scope = NULL WHERE id = 1')
  })

const waitFor = async (cond: () => Promise<boolean>, ms = 3000): Promise<void> => {
  const t0 = Date.now()
  while (!(await cond())) {
    if (Date.now() - t0 > ms) throw new Error('waitFor timed out')
    await new Promise(r => setTimeout(r, 15))
  }
}

describe('blocksSyncedObserver — server overrides a non-pending local row (disk + live heal)', () => {
  it('overwrites a 0-stamped pristine default with the older server row, on disk AND in the cache', async () => {
    // A deterministic-id default minted on read-as-absent: 0-stamped (pristine
    // sentinel), non-pending (no ps_crud), read into the cache at app start.
    // The steady-state drain heals it — no separate healing mode.
    const localDefault = data({ content: 'default', updatedAt: 0 })
    await seedLocalBlock(localDefault)
    const { observer, cache } = start({ getMaterializability: constMat('copy') })
    cache.setSnapshot(localDefault)

    // The real, authoritative server value arrives in staging — nonzero stamp.
    await put(data({ content: 'real synced config', updatedAt: 3000 }))
    await observer.flush()

    // Disk: the server value replaced the pristine default via the stamp-0
    // exemption.
    expect(await blocks()).toEqual([{ id: 'b1', content: 'real synced config' }])
    // Cache (in-session): plain LWW accepts the server row because it out-stamps
    // the 0 sentinel — the LIVE heal, no reload, no force-heal needed.
    expect(cache.getSnapshot('b1')).toMatchObject({ content: 'real synced config' })
  })

  it('also overwrites a strictly-newer NON-pending local row ON DISK (replay transient, echo converges)', async () => {
    // No strictly-newer DISK protection. A nonzero local row strictly newer than
    // an older delivery, with no pending upload, is an acked edit facing a stale
    // in-flight replay. The gate applies the older server row on disk — a
    // transient revert the upload echo (server stamp >= local via the floor+bump)
    // converges. A genuinely-unsent edit would be pending and is still guarded.
    const localEdit = data({ content: 'my edit', updatedAt: 9000 })
    await seedLocalBlock(localEdit)
    const { observer } = start({ getMaterializability: constMat('copy') })

    await put(data({ content: 'stale server', updatedAt: 3000 }))
    await observer.flush()

    expect(await blocks()).toEqual([{ id: 'b1', content: 'stale server' }])
  })

  it('does NOT surface that disk transient in the live cache (no stale-echo flash)', async () => {
    // Same replay as above, but with the real edit live in the cache (the UI is
    // showing it). The disk gate still transiently reverts, but the cache write
    // is LWW: it rejects the older server row, so the cache keeps the edit and no
    // handle is woken — no new→old→new flash. The echo re-converges disk; a
    // reload would rehydrate from the (by-then healed) disk.
    const localEdit = data({ content: 'my edit', updatedAt: 9000 })
    await seedLocalBlock(localEdit)
    const { observer, cache } = start({ getMaterializability: constMat('copy') })
    cache.setSnapshot(localEdit)

    await put(data({ content: 'stale server', updatedAt: 3000 }))
    await observer.flush()

    // Disk took the transient revert; the live cache did not.
    expect(await blocks()).toEqual([{ id: 'b1', content: 'stale server' }])
    expect(cache.getSnapshot('b1')).toMatchObject({ content: 'my edit' })
  })
})

describe('blocksSyncedObserver — drain', () => {
  it('materializes a queued plaintext row into blocks and drains the queue', async () => {
    await put(data({ content: 'plain' }))
    const { observer } = start({ getMaterializability: constMat('copy') })

    await observer.flush()

    expect(await blocks()).toEqual([{ id: 'b1', content: 'plain' }])
    expect(await queueLen()).toBe(0)
  })

  it('hard-deletes a removed row', async () => {
    await put(data({ content: 'doomed' }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()
    expect(await blocks()).toHaveLength(1)

    await del('b1')
    await observer.flush()
    expect(await blocks()).toEqual([])
  })

  it('coalesces a re-delivery within one drain (latest content wins, applied once)', async () => {
    await put(data({ content: 'v1' }))
    await put(data({ content: 'v2', updatedAt: 2 })) // re-delivery before any drain
    const { observer } = start({ getMaterializability: constMat('copy') })

    await observer.flush()

    expect(await blocks()).toEqual([{ id: 'b1', content: 'v2' }])
    expect(await queueLen()).toBe(0)
  })

  it('decrypts an e2ee row when the WK is available', async () => {
    const plain = data({ id: 'e1', workspaceId: 'ws-e2ee', content: 'secret' })
    const { getCek, params } = await e2eeStaging(plain)
    await put(plain, params)
    const { observer } = start({ getMaterializability: constMat('decrypt'), getCek })

    await observer.flush()

    expect(await blocks()).toEqual([{ id: 'e1', content: 'secret' }])
  })

  it('invalidates the cache and handles for an applied row', async () => {
    await put(data({ content: 'fresh' }))
    const { observer, cache, notifications } = start({ getMaterializability: constMat('copy') })
    cache.subscribe('b1', () => {}) // sync writes only a row a reader holds or watches

    await observer.flush()

    expect(cache.getSnapshot('b1')).toMatchObject({ content: 'fresh' })
    expect(notifications).toHaveLength(1)
    expect([...(notifications[0]!.rowIds ?? [])]).toEqual(['b1'])
  })
})

describe('blocksSyncedObserver — a row another member wrote badly', () => {
  it('does not hold back rows from other workspaces, in its window or after it', async () => {
    const { observer } = start({ getMaterializability: constMat('copy') })
    const bad = data({ id: 'bad', workspaceId: 'ws-shared' })
    await put(bad, stagingCiphertextParams(bad, {
      content: 'x', properties_json: '{', references_json: '[]',
    }))
    await put(data({ id: 'mine' }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await observer.flush()
    await put(data({ id: 'mine-later' }))
    await observer.flush()
    warn.mockRestore()

    expect((await blocks()).map(row => row.id)).toEqual(['mine', 'mine-later'])
    expect(await queueLen()).toBe(0)
    expect(await unapplied('ws-shared')).toEqual(['bad'])
  })

  it('still wakes the queries for the rows after one whose references are not a list', async () => {
    const { observer, notifications } = start({
      getMaterializability: constMat('copy'), getInvalidationRules: () => [kernelInvalidationRule],
    })
    const bad = data({ id: 'bad', workspaceId: 'ws-shared' })
    await put(bad, stagingCiphertextParams(bad, {
      content: 'x', properties_json: '{}', references_json: '{}',
    }))
    await put(data({ id: 'mine', properties: { types: ['page'] } }))
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    setDevAssertionsEnabled(false)
    try { await observer.flush() } finally { setDevAssertionsEnabled(true); warn.mockRestore() }

    const keys = notifications.flatMap(n => [...n.plugin?.get(TYPED_BLOCKS_TYPE_CHANNEL) ?? []])
    expect(keys.some(key => key.includes('ws-plain') && key.includes('page'))).toBe(true)
  })
})

describe('blocksSyncedObserver — defer + drainWorkspace', () => {
  it('leaves an un-keyed e2ee row in staging, then materializes it on drainWorkspace', async () => {
    const plain = data({ id: 'e1', workspaceId: 'ws-e2ee', content: 'locked' })
    const { getCek, params } = await e2eeStaging(plain)
    await put(plain, params)

    // First the workspace is not materializable (no WK loaded yet).
    let mat: 'defer' | 'decrypt' = 'defer'
    const { observer } = start({ getMaterializability: () => mat, getCek })
    await observer.flush()
    expect(await blocks()).toEqual([]) // deferred — staged, not materialized
    expect(await queueLen()).toBe(0) // but the queue entry was consumed

    // WK arrives → the workspace becomes materializable; §8 calls drainWorkspace.
    mat = 'decrypt'
    await observer.drainWorkspace('ws-e2ee', 'all')
    expect(await blocks()).toEqual([{ id: 'e1', content: 'locked' }])
  })

  it('drains a deferred backlog in bounded windows, committing each independently', async () => {
    // A workspace that synced while still unpinned (fresh-device initial sync)
    // defers every row AND has its queue signal consumed — only a later
    // drainWorkspace recovers it. With a large staged backlog that recovery
    // drain must be windowed like the queue drain: a single unbounded
    // materialize pass wraps every upsert in one transaction that freezes the
    // tab and, on any mid-pass failure, rolls back ALL progress (the bug that
    // stranded ~230k rows on a real client). Fail the 2nd window and assert the
    // 1st survived — the old single-transaction drain would leave 0 rows.
    for (let i = 0; i < 4; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
    let mode: Materializability = 'defer'
    let windows = 0
    const getMaterializability: GetMaterializability = () => {
      if (mode === 'defer') return 'defer'
      windows += 1
      if (windows >= 2) throw new Error('boom')
      return 'copy'
    }
    const errors: unknown[] = []
    const { observer } = start({ getMaterializability, drainChunkSize: 2, onError: e => errors.push(e) })
    await observer.flush()
    expect(await blocks()).toEqual([]) // all deferred; queue consumed
    expect(await queueLen()).toBe(0)

    mode = 'copy'
    // And it REJECTS: the awaiters (the key gate, the once-per-client reconcile
    // rescan) treat resolution as "the workspace is materialized" and act on it
    // irreversibly, so a pass that stopped two windows in must not report
    // success (km-fsxp).
    await expect(observer.drainWorkspace('ws', 'all')).rejects.toThrow('boom')

    // Window 1 (b0,b1) committed; window 2's throw didn't roll it back.
    expect(await blocks()).toEqual([{ id: 'b0', content: 'c0' }, { id: 'b1', content: 'c1' }])
    expect(errors.some(e => e instanceof Error && e.message === 'boom')).toBe(true)
  })

  it('reports its progress once the pass has its id set and after every committed window', async () => {
    for (let i = 0; i < 5; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
    const { observer } = start({ getMaterializability: constMat('copy'), drainChunkSize: 2 })
    await observer.flush()

    const seen: Array<{ done: number; total: number }> = []
    await observer.drainWorkspace('ws', 'all', progress => seen.push({ ...progress }))
    expect(seen).toEqual([
      { done: 0, total: 5 },
      { done: 2, total: 5 },
      { done: 4, total: 5 },
      { done: 5, total: 5 },
    ])
  })
})

describe('blocksSyncedObserver — the queue-blind rescan is observable', () => {
  it('flags a workspace rescan as in flight, and never flags a queue drain', async () => {
    // `drainWorkspace` rewrites `blocks` straight from `blocks_synced` and
    // stages nothing, so this flag is a reader's ONLY trace of it. A queue
    // drain must not set it: a flag that meant "the observer is busy" would
    // make every consumer refuse for the whole of ordinary sync.
    await put(data({ id: 'b1', workspaceId: 'ws', content: 'c1' }))
    const { observer } = start({ getMaterializability: constMat('copy') })

    const queued = observer.flush()
    expect(observer.isRematerializingWorkspace('ws')).toBe(false)
    await queued
    expect(observer.isRematerializingWorkspace('ws')).toBe(false)

    // Set at ENQUEUE, not at the first window: a rescan waiting its turn on the
    // chain will still rewrite `blocks` before any consumer hears otherwise.
    const rescan = observer.drainWorkspace('ws', 'all')
    expect(observer.isRematerializingWorkspace('ws')).toBe(true)
    // And scoped to it: someone who navigated to another workspace must not be
    // refused for the whole of this one's rescan.
    expect(observer.isRematerializingWorkspace('ws-other')).toBe(false)
    await rescan
    expect(observer.isRematerializingWorkspace('ws')).toBe(false)
  })

  it('clears the staging flag on rows it decided, and leaves it on the rest', async () => {
    // The durable record of "this device downloaded a row it has not applied",
    // written by the drain in the transaction that decides it — every one-way
    // pass reads exactly this. A delivery arrives flagged (the raw put omits
    // the column, so it takes its default); only a decision clears it.
    await put(data({ id: 'applied', workspaceId: 'ws', content: 'c1' }))
    let mode: Materializability = 'copy'
    const { observer } = start({ getMaterializability: () => mode })
    await observer.flush()
    expect(await unapplied('ws')).toEqual([])

    mode = 'defer'
    await put(data({ id: 'deferred', workspaceId: 'ws', content: 'c2' }))
    await observer.flush()
    expect(await unapplied('ws')).toEqual(['deferred'])

    // And the re-pass that can finally apply it clears it — the flag is state,
    // not a one-way tripwire.
    mode = 'copy'
    await observer.drainWorkspace('ws', 'all')
    expect(await unapplied('ws')).toEqual([])
  })

  it('clears the flag for its own echo, which no drain will ever apply', async () => {
    // Every local write comes back down the stream and re-stages carrying the
    // stamp it was written with, so I1 skip-stales it — no `blocks` write, and
    // the re-delivery has already reset the flag. Left set, a device that is
    // merely WRITING reads as permanently behind and refuses every one-way
    // pass: the refuse-on-your-own-progress bug, back through a new door.
    await put(data({ id: 'mine', workspaceId: 'ws', content: 'v1', updatedAt: 7 }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()
    expect(await unapplied('ws')).toEqual([])

    await put(data({ id: 'mine', workspaceId: 'ws', content: 'v1', updatedAt: 7 }))
    await observer.flush()

    expect(await unapplied('ws')).toEqual([])
  })

  it('clears the flag for a row it cannot apply but nobody can see either', async () => {
    // A staged tombstone with no local row shows the block to no reader on
    // either side, and every protected pass scans `deleted = 0`. Left flagged
    // it would be a gap no drain can clear and no pass can be harmed by — one
    // corrupt tombstone blocking the workspace forever.
    await put(data({ id: 'dead', workspaceId: 'ws', content: 'gone', deleted: true }))
    const { observer } = start({ getMaterializability: constMat('defer') })
    await observer.flush()

    expect(await unapplied('ws')).toEqual([])
  })

  it('keeps the flag on a tombstone whose local row is still live', async () => {
    // The other half of the same rule: this one the passes CAN see, and the
    // server says it is gone.
    await seedLocalBlock(data({ id: 'doomed', workspaceId: 'ws', content: 'visible' }))
    await put(data({ id: 'doomed', workspaceId: 'ws', content: 'gone', deleted: true, updatedAt: 9 }))
    const { observer } = start({ getMaterializability: constMat('defer') })
    await observer.flush()

    expect(await unapplied('ws')).toEqual(['doomed'])
  })

  it('does not leave the workspace flagged as rematerializing when a window throws', async () => {
    // The count is decremented off the promise precisely so that it settles on
    // every exit, not just the clean one — and a THROWING window is the exit
    // that matters, because unlike dispose it leaves the observer live and
    // reachable. Leaked, `workspaceViewGap` answers `transient: true` for the
    // rest of the session and the properties-migration runner, which re-arms on
    // exactly that, retries forever against a refusal nothing will clear.
    await put(data({ id: 'r1', workspaceId: 'ws', content: 'c' }))
    await env.db.execute('DELETE FROM blocks_synced_changes')
    const { observer } = start({
      getMaterializability: () => { throw new Error('boom') },
      onError: () => {},
    })

    await expect(observer.drainWorkspace('ws', 'all')).rejects.toThrow('boom')
    expect(observer.isRematerializingWorkspace('ws')).toBe(false)
  })

  it('rejects a rescan the observer was disposed before it ever started', async () => {
    // Same rule one step earlier: a rescan still waiting its turn on the chain
    // when the tab closes has materialized nothing, and its awaiter must not be
    // handed the resolution it writes the recovery marker on.
    await put(data({ id: 'b1', workspaceId: 'ws', content: 'c1' }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    const rescan = observer.drainWorkspace('ws', 'all')
    observer.dispose()
    await expect(rescan).rejects.toThrow(/disposed/)
  })

  it('rejects a rescan that dispose() cut short, rather than reporting it done', async () => {
    // `runReconcileRescan` writes its once-per-(workspace, client) marker on
    // this promise resolving, and the key gate opens the workspace on it. A tab
    // closed partway through must retire neither (km-fsxp).
    for (let i = 0; i < 4; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
    let mode: Materializability = 'defer'
    let windows = 0
    let live: { dispose(): void } | null = null
    const getMaterializability: GetMaterializability = () => {
      if (mode === 'defer') return 'defer'
      windows += 1
      if (windows >= 1) live?.dispose()
      return 'copy'
    }
    const errors: unknown[] = []
    const { observer } = start({
      getMaterializability, drainChunkSize: 2, onError: e => errors.push(e),
    })
    await observer.flush()
    expect(await blocks()).toEqual([]) // all deferred; queue consumed

    mode = 'copy'
    live = observer
    await expect(observer.drainWorkspace('ws', 'all')).rejects.toThrow(/disposed/)
    // Window 1 committed before the teardown landed. That the pass is resumable
    // is exactly why its caller has to be told it did not finish.
    expect(await blocks()).toEqual([{ id: 'b0', content: 'c0' }, { id: 'b1', content: 'c1' }])
    // REJECTED but not REPORTED. The disposal checks inside the drain loops
    // reach the same catch as a genuine failure, and routing them to `onError`
    // means the default handler warns on every tab close mid-drain.
    expect(errors).toEqual([])
  })
})

describe('blocksSyncedObserver — operator rematerialization (km-boj1)', () => {
  /** A delivery whose queue entry a drain consumed without applying it — the
   *  state the durable gap lives in, and the one nothing re-delivers. */
  const deliverAndConsumeQueue = async (d: BlockData) => {
    await put(d)
    await env.db.execute('DELETE FROM blocks_synced_changes')
  }

  it('re-applies a durably unapplied row the queue can no longer reach', async () => {
    // The shape measured on the production graph: `blocks` holds the row at the
    // stamp-0 speculative-mint sentinel while `blocks_synced` holds the server's
    // version at a real stamp with byte-identical content, and the queue entry
    // is long gone. The seed cannot clear the flag (I2 — equal stamps at 0
    // prove nothing about content), the drain WOULD clear it by applying, and
    // nothing re-delivers it. So the flag is correct and permanently stuck.
    await seedLocalBlock(data({
      id: 'stuck', workspaceId: 'ws', content: 'same',
      createdAt: 0, updatedAt: 0, userUpdatedAt: 0,
    }))
    await deliverAndConsumeQueue(data({
      id: 'stuck', workspaceId: 'ws', content: 'same',
      createdAt: 500, updatedAt: 900, userUpdatedAt: 900,
    }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()
    expect(await unapplied('ws')).toEqual(['stuck'])

    expect(await observer.drainWorkspace('ws', 'unapplied'))
      .toMatchObject({ scope: 'unapplied', scanned: 1, applied: 1, resolved: 1 })
    expect(await unapplied('ws')).toEqual([])
    // APPLIED, not declared-fine. The flag drops because `blocks` now holds the
    // staged row — including the mint metadata a 0-stamped row lacks, which is
    // the whole of what the staged version was still carrying.
    expect(await env.db.get('SELECT updated_at, created_at FROM blocks WHERE id = ?', ['stuck']))
      .toMatchObject({ updated_at: 900, created_at: 500 })
  })

  it('looks at only the flagged rows, so the pass is the size of the gap', async () => {
    // Why the narrow scope is the default: on the measured device the durable
    // gap is ~1.1k rows inside a workspace of hundreds of thousands, and
    // re-judging every row the flag already vouches for is what makes a remedy
    // one an operator does not run.
    await deliverAndConsumeQueue(data({ id: 'stuck', workspaceId: 'ws', content: 'c' }))
    await put(data({ id: 'fine', workspaceId: 'ws', content: 'c' }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()
    expect(await unapplied('ws')).toEqual(['stuck'])

    expect(await observer.drainWorkspace('ws', 'unapplied')).toMatchObject({ scanned: 1 })
    // And `all` is the wider pass it is narrower than — same workspace, both
    // rows. It repaired nothing, and says so: at this point every row is
    // already resolved, and the wide pass re-DECIDES all of them. Counting
    // decisions instead of flags actually moved would report a settled
    // workspace as one this pass had just repaired end to end — on a real graph,
    // hundreds of thousands of rows of it.
    expect(await observer.drainWorkspace('ws', 'all'))
      .toMatchObject({ scope: 'all', scanned: 2, applied: 0, resolved: 0 })
  })

  it('flags the narrow pass as in flight too', async () => {
    // It writes fewer rows, not none. A reader that saw no rescan outstanding
    // while `blocks` was being rewritten under it is exactly the blindness this
    // counter exists to close, and the narrow scope does not exempt itself.
    await deliverAndConsumeQueue(data({ id: 'stuck', workspaceId: 'ws', content: 'c' }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()

    const pass = observer.drainWorkspace('ws', 'unapplied')
    expect(observer.isRematerializingWorkspace('ws')).toBe(true)
    await pass
    expect(observer.isRematerializingWorkspace('ws')).toBe(false)
  })

  it('reports the gap it made BIGGER', async () => {
    // A rematerialization is not monotonic. A workspace that answers `defer`
    // re-flags rows an earlier drain had legitimately cleared — here a staged
    // tombstone that was invisible on both sides until its local row came back —
    // so the operator's count can go UP. Without this number the only honest
    // reading of that is "something happened", which is where they started.
    await put(data({
      id: 'back', workspaceId: 'ws', content: 'gone', deleted: true, updatedAt: 9,
    }))
    const { observer } = start({ getMaterializability: constMat('defer') })
    await observer.flush()
    expect(await unapplied('ws')).toEqual([])

    await seedLocalBlock(data({ id: 'back', workspaceId: 'ws', content: 'restored' }))

    expect(await observer.drainWorkspace('ws', 'unapplied'))
      .toMatchObject({ scanned: 0, reflagged: 0 })   // the flag says nothing to do…
    expect(await observer.drainWorkspace('ws', 'all'))
      .toMatchObject({ scanned: 1, resolved: 0, reflagged: 1 })  // …and the wide scope disagrees
    expect(await unapplied('ws')).toEqual(['back'])
  })

  it('reports why the rows it could not apply are still flagged', async () => {
    // A pass that leaves the gap open has not failed — these two counts are the
    // answer to "so why is it still refusing", and they are the two that a
    // re-run does not change: `deferred` wants the workspace materializable,
    // `quarantined` wants bytes that decode.
    await deliverAndConsumeQueue(data({ id: 'locked', workspaceId: 'ws', content: 'c' }))
    const { observer } = start({ getMaterializability: constMat('defer') })
    await observer.flush()

    expect(await observer.drainWorkspace('ws', 'unapplied'))
      .toMatchObject({ scanned: 1, applied: 0, deferred: 1, quarantined: 0, resolved: 0 })
    expect(await unapplied('ws')).toEqual(['locked'])
  })
})

describe('blocksSyncedObserver — robustness', () => {
  it('quarantines an undecryptable row without wedging the rest of the batch', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const wrongKey = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const enc = (k: CryptoKey, d: BlockData) =>
      encodeForWire(
        {
          id: d.id, workspace_id: d.workspaceId, content: d.content,
          properties_json: JSON.stringify(d.properties),
          references_json: JSON.stringify(d.references),
        },
        'e2ee', async () => k,
      )

    const good = data({ id: 'good', workspaceId: 'ws-e2ee', content: 'readable' })
    const bad = data({ id: 'bad', workspaceId: 'ws-e2ee', content: 'unreadable' })
    await put(good, stagingCiphertextParams(good, await enc(key, good)))
    // A well-formed envelope sealed under a DIFFERENT key → AEAD verification
    // fails. One such row must not block the rest of the drain.
    await put(bad, stagingCiphertextParams(bad, await enc(wrongKey, bad)))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { observer } = start({ getMaterializability: constMat('decrypt'), getCek: async () => key })
    await observer.flush()
    warn.mockRestore()

    // The good row materialized; the bad row was quarantined (skipped); the
    // queue fully drained — no wedge, no infinite-retry head-of-line block.
    // (The quarantine contract itself — out.quarantined — is asserted at the
    // materialize unit level.)
    expect(await blocks()).toEqual([{ id: 'good', content: 'readable' }])
    expect(await queueLen()).toBe(0)
  })

  it('isolates a throwing plugin invalidation rule: watermark still advances and the handle still invalidates (#191)', async () => {
    // A plugin InvalidationRule is a live extension point. Before #191's fix, a
    // throw from one rule propagated out of snapshotsToChangeNotification →
    // applySyncInvalidation, aborting the drain AFTER the committed materialize
    // but BEFORE its watermark DELETE: the row stayed queued, and on retry the
    // disk gate skip-staled the now-equal stamp so handleStore.invalidate never
    // re-fired — a permanently-stale UI. Per-rule isolation now lets the kernel
    // notification AND the watermark DELETE both run.
    //
    // The rule throws on EVERY call (the worst case: a permanently-buggy plugin,
    // which is also what could strand a window forever pre-fix). We then assert
    // the second flush does not invoke it — proving the watermark advanced and the
    // row was NOT requeued for a (futile, skip-staled) reprocess.
    let calls = 0
    const flakyRule: InvalidationRule = {
      id: 'test.flaky-rule',
      collectFromSnapshots: () => { calls += 1; throw new Error('rule boom') },
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    await put(data({ content: 'fresh' }))
    const { observer, cache, notifications } = start({
      getMaterializability: constMat('copy'),
      getInvalidationRules: () => [flakyRule],
    })
    cache.subscribe('b1', () => {}) // sync writes only a row a reader holds or watches

    await observer.flush()
    const callsInFirstFlush = calls
    // A second flush would re-run the rule if the row were still queued.
    await observer.flush()
    warn.mockRestore()

    // The throw didn't abort the watermark DELETE: the row materialized and the
    // queue fully drained — no retry-on-equal-stamp that would lose the notify.
    expect(await blocks()).toEqual([{ id: 'b1', content: 'fresh' }])
    expect(await queueLen()).toBe(0)
    expect(cache.getSnapshot('b1')).toMatchObject({ content: 'fresh' })
    expect(callsInFirstFlush).toBeGreaterThan(0)
    expect(calls).toBe(callsInFirstFlush) // not reprocessed despite the throw
    // The kernel notification still reached the handle store despite the throw —
    // the handle for b1 is invalidated, not permanently stale.
    expect(notifications).toHaveLength(1)
    expect([...(notifications[0]!.rowIds ?? [])]).toEqual(['b1'])
  })

  it('drains a backlog larger than the chunk size across bounded windows', async () => {
    // 5 distinct queued rows, chunk size 2 → three windows (2 + 2 + 1). One
    // flush must loop until the whole backlog is materialized and the queue is
    // empty — the regression was a single unbounded pass over the entire queue.
    for (let i = 0; i < 5; i++) await put(data({ id: `b${i}`, content: `c${i}` }))
    const { observer } = start({ getMaterializability: constMat('copy'), drainChunkSize: 2 })

    await observer.flush()

    expect(await blocks()).toEqual([
      { id: 'b0', content: 'c0' }, { id: 'b1', content: 'c1' },
      { id: 'b2', content: 'c2' }, { id: 'b3', content: 'c3' },
      { id: 'b4', content: 'c4' },
    ])
    expect(await queueLen()).toBe(0)
  })

  it('commits each window independently, so a mid-backlog failure keeps prior progress', async () => {
    for (let i = 0; i < 4; i++) await put(data({ id: `b${i}`, content: `c${i}` }))
    // getMaterializability is resolved once per window (all rows share a
    // workspace); throw on the second window so its materialize aborts.
    let windows = 0
    const getMaterializability: GetMaterializability = () => {
      windows += 1
      if (windows >= 2) throw new Error('boom')
      return 'copy'
    }
    const errors: unknown[] = []
    const { observer } = start({
      getMaterializability, drainChunkSize: 2, onError: e => errors.push(e),
    })

    await expect(observer.flush()).rejects.toThrow('boom')

    // First window (b0,b1) committed and consumed; the second window's failure
    // left its rows queued for a later retry rather than rolling back everything.
    expect(await blocks()).toEqual([{ id: 'b0', content: 'c0' }, { id: 'b1', content: 'c1' }])
    expect(await queueLen()).toBe(2)
    // The failure surfaced via onError (the initial start() drain and the
    // explicit flush both reach the throwing window) AND rejected the barrier
    // that was awaited on it.
    expect(errors.length).toBeGreaterThanOrEqual(1)
    expect(errors.every(e => e instanceof Error && e.message === 'boom')).toBe(true)
  })

  it('keeps a locally-edited block when the server re-delivers it (collapse → single upsert, skip-staled)', async () => {
    // `put` is INSERT OR REPLACE, so re-delivering an existing staged row fires
    // DELETE then INSERT. The blocks_synced_changes_insert trigger collapses
    // that to a single 'upsert' at enqueue, which the drain then skip-stales
    // against the user's pending local edit (newer local stamp + pending
    // upload). The unsent edit must survive the re-delivery.
    await put(data({ content: 'server v1', updatedAt: 1 }))
    const { observer } = start({ getMaterializability: constMat('copy'), drainChunkSize: 1 })
    await observer.flush()
    expect(await blocks()).toEqual([{ id: 'b1', content: 'server v1' }])

    // The user edits b1 locally; the edit is queued for upload (pending).
    await env.db.execute(
      'UPDATE blocks SET content = ?, updated_at = ? WHERE id = ?', ['local edit', 100, 'b1'],
    )
    await env.db.execute(
      "INSERT INTO ps_crud (tx_id, data) VALUES (1, json_object('op','PATCH','type','blocks','id',?,'data',json_object()))",
      ['b1'],
    )

    // Server re-delivers b1 → REPLACE → collapsed to a single 'upsert'.
    await put(data({ content: 'server v2', updatedAt: 2 }))
    await observer.flush()

    // The local edit survives (skip-staled), and the queue still fully drains.
    expect(await blocks()).toEqual([{ id: 'b1', content: 'local edit' }])
    expect(await queueLen()).toBe(0)
  })

  it('skip-if-staged: a lone delete whose staging row still exists does not drop the block (defense-in-depth)', async () => {
    // The enqueue-collapse means a REPLACE nets a single 'upsert', so a lone
    // 'delete' with the staging row still present no longer arises from the
    // normal trigger path. The materialize guard (readExistingStagingIds) stays
    // as defense-in-depth: if such a 'delete' ever reaches the drain, the
    // still-present staging row proves the row is alive (a REPLACE artifact, not
    // a stream-exit), so the block must survive.
    await put(data({ content: 'server v1', updatedAt: 1 }))
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()
    expect(await blocks()).toEqual([{ id: 'b1', content: 'server v1' }])

    // The staging row for b1 is still present. Manually enqueue a lone 'delete'
    // (the artifact the collapse would normally absorb) to exercise the guard.
    await env.db.execute("INSERT INTO blocks_synced_changes (id, op) VALUES ('b1', 'delete')")
    await observer.flush()

    // The block survives because its staging row still exists; queue drains.
    expect(await blocks()).toEqual([{ id: 'b1', content: 'server v1' }])
    expect(await queueLen()).toBe(0)
  })

  it('survives a restart: a queued change persists for a fresh observer (durable queue)', async () => {
    await put(data({ content: 'persisted' }))

    // Observer A starts but is disposed before its startup drain runs.
    const a = start({ getMaterializability: constMat('copy') })
    a.observer.dispose()
    expect(await blocks()).toEqual([]) // A never drained
    expect(await queueLen()).toBe(1) // change is still durably queued

    // A fresh observer (a "reload") drains the persisted change.
    const b = start({ getMaterializability: constMat('copy') })
    await b.observer.flush()
    expect(await blocks()).toEqual([{ id: 'b1', content: 'persisted' }])
  })

  it('auto-drains via the onChange subscription (no explicit flush)', async () => {
    start({ getMaterializability: constMat('copy') })
    await put(data({ content: 'autopilot' }))

    await waitFor(async () => (await blocks()).length === 1)
    expect(await blocks()).toEqual([{ id: 'b1', content: 'autopilot' }])
  })
})

describe('blocksSyncedObserver — cycle detection (§4.7)', () => {
  it('emits cycleDetected for a sync-applied 2-cycle (startIds cover both members)', async () => {
    const events: CycleDetectedEvent[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { observer } = start({
      getMaterializability: constMat('copy'),
      onCycleDetected: e => events.push(e),
    })

    // Seed A, B (no parents) and materialize them.
    await put(data({ id: 'A', parentId: null, updatedAt: 1 }))
    await put(data({ id: 'B', parentId: null, updatedAt: 1 }))
    await observer.flush()

    // Two sync-applied moves close the loop: A under B, B under A (both
    // strictly newer so they apply). The observer writes with source = NULL,
    // so the parent-workspace invariant trigger is bypassed, exactly like
    // PowerSync's CRUD-apply — letting the cycle form.
    await put(data({ id: 'A', parentId: 'B', updatedAt: 2 }))
    await put(data({ id: 'B', parentId: 'A', updatedAt: 2 }))
    await observer.flush()

    expect(events.length).toBeGreaterThanOrEqual(1)
    const startIds = new Set<string>()
    for (const ev of events) {
      expect(ev.workspaceId).toBe('ws-plain')
      expect(ev.txIdsInvolved).toEqual([]) // sync writes carry no tx_id
      ev.startIds.forEach(id => startIds.add(id))
    }
    expect([...startIds].sort()).toEqual(['A', 'B'])
    const cycleWarns = warn.mock.calls.filter(c => String(c[0]).includes('cycleDetected'))
    expect(cycleWarns).toHaveLength(events.length)
    warn.mockRestore()
  })

  it('emits cycleDetected for a sync-applied 3-cycle (startIds cover all three members)', async () => {
    // The 2-cycle test above only walks one hop; this drives the cycleScanSql
    // recursion across three members (A→B→C→A) to confirm n>2 loops are caught.
    const events: CycleDetectedEvent[] = []
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const { observer } = start({
      getMaterializability: constMat('copy'),
      onCycleDetected: e => events.push(e),
    })

    await put(data({ id: 'A', parentId: null, updatedAt: 1 }))
    await put(data({ id: 'B', parentId: null, updatedAt: 1 }))
    await put(data({ id: 'C', parentId: null, updatedAt: 1 }))
    await observer.flush()

    // Three sync-applied moves close the loop A→B→C→A (all strictly newer).
    await put(data({ id: 'A', parentId: 'B', updatedAt: 2 }))
    await put(data({ id: 'B', parentId: 'C', updatedAt: 2 }))
    await put(data({ id: 'C', parentId: 'A', updatedAt: 2 }))
    await observer.flush()

    expect(events.length).toBeGreaterThanOrEqual(1)
    const startIds = new Set<string>()
    for (const ev of events) {
      expect(ev.workspaceId).toBe('ws-plain')
      ev.startIds.forEach(id => startIds.add(id))
    }
    expect([...startIds].sort()).toEqual(['A', 'B', 'C'])
    warn.mockRestore()
  })

  it('does not fire when a sync-applied move does not close a loop', async () => {
    const events: CycleDetectedEvent[] = []
    const { observer } = start({
      getMaterializability: constMat('copy'),
      onCycleDetected: e => events.push(e),
    })
    await put(data({ id: 'A', parentId: null, updatedAt: 1 }))
    await put(data({ id: 'B', parentId: null, updatedAt: 1 }))
    await observer.flush()

    await put(data({ id: 'B', parentId: 'A', updatedAt: 2 })) // one move, no loop
    await observer.flush()

    expect(events).toEqual([])
  })

  it('does not fire on a pure content edit', async () => {
    const events: CycleDetectedEvent[] = []
    const { observer } = start({
      getMaterializability: constMat('copy'),
      onCycleDetected: e => events.push(e),
    })
    await put(data({ id: 'A', parentId: null, content: 'v1', updatedAt: 1 }))
    await observer.flush()

    await put(data({ id: 'A', parentId: null, content: 'v2', updatedAt: 2 }))
    await observer.flush()

    expect(events).toEqual([])
  })
})

describe('blocksSyncedObserver — drain stats', () => {
  it('reports one summary per drain, summed over its windows', async () => {
    for (let i = 0; i < 5; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
    const seen: SyncDrainStats[] = []
    const { observer } = start({
      getMaterializability: constMat('copy'), drainChunkSize: 2, onDrainStats: stats => seen.push(stats),
    })
    await observer.flush()

    expect(seen).toHaveLength(1)
    expect(seen[0]).toMatchObject({
      source: 'queue', completed: true, windows: 3, rows: 5, applied: 5, deferred: 0, deleted: 0,
    })
    const { wallMs, readMs, decodeMs, writeMs, invalidateMs, bookkeepingMs } = seen[0]!
    for (const stage of [readMs, decodeMs, writeMs, invalidateMs, bookkeepingMs]) {
      expect(stage).toBeGreaterThan(0)
    }
    expect(readMs + decodeMs + writeMs + invalidateMs + bookkeepingMs).toBeLessThanOrEqual(wallMs)

    // A flush with nothing queued ran no window, so it has nothing to report.
    await observer.flush()
    expect(seen).toHaveLength(1)

    await observer.drainWorkspace('ws', 'all')
    expect(seen[1]).toMatchObject({ source: 'workspace', completed: true, windows: 3, rows: 5, applied: 0 })
  })

  it('reports the windows a failed drain got through, marked incomplete', async () => {
    for (let i = 0; i < 4; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
    let windows = 0
    const getMaterializability: GetMaterializability = () => {
      windows += 1
      if (windows >= 2) throw new Error('boom')
      return 'copy'
    }
    const seen: SyncDrainStats[] = []
    const { observer } = start({
      getMaterializability, drainChunkSize: 2, onError: () => {}, onDrainStats: stats => seen.push(stats),
    })
    await expect(observer.flush()).rejects.toThrow('boom')
    // The observer's own start-up drain may be the one that threw; either way
    // exactly the first window was applied before the failure.
    expect(seen[0]).toMatchObject({ source: 'queue', completed: false, windows: 1, rows: 2, applied: 2 })
  })

  it('keeps a drain intact when its stats listener throws', async () => {
    await put(data({ id: 'b0', workspaceId: 'ws', content: 'c0' }))
    const errors: unknown[] = []
    const { observer } = start({
      getMaterializability: constMat('copy'),
      onError: e => errors.push(e),
      onDrainStats: () => { throw new Error('listener') },
    })
    await observer.flush().catch(() => {})
    errors.length = 0
    // A pass of our own, so the promise under test is the one that reported.
    await expect(observer.drainWorkspace('ws', 'all')).resolves.toMatchObject({ scanned: 1 })
    expect(errors).toEqual([new Error('listener')])
  })

})

describe('blocksSyncedObserver — handle invalidation during a backlog', () => {
  const stageFive = async () => {
    for (let i = 0; i < 5; i++) await put(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` }))
  }
  const rowIds = (n: { rowIds?: ReadonlySet<string> | readonly string[] }) => [...(n.rowIds ?? [])].sort()

  it('delivers the first window at once and the rest of the drain together', async () => {
    await stageFive()
    const { observer, notifications, staleMarks, cache } = start({
      getMaterializability: constMat('copy'), drainChunkSize: 2, backlogInvalidationIntervalMs: 60_000,
    })
    cache.subscribe('b4', () => {}) // sync writes only a row a reader holds or watches
    await observer.flush()

    expect(notifications.map(rowIds)).toEqual([['b0', 'b1'], ['b2', 'b3', 'b4']])
    // Staleness is not part of what waits, and neither is the cache.
    expect(staleMarks.map(rowIds)).toEqual([['b0', 'b1'], ['b2', 'b3'], ['b4']])
    expect(cache.getSnapshot('b4')).toMatchObject({ content: 'c4' })
  })

  it('delivers the first window of a later drain at once too', async () => {
    await stageFive()
    const { observer, notifications } = start({
      getMaterializability: constMat('copy'), drainChunkSize: 2, backlogInvalidationIntervalMs: 60_000,
    })
    await observer.flush()
    notifications.length = 0

    // One transaction, so the second batch is one delivery and one drain.
    await env.db.writeTransaction(async (tx) => {
      for (let i = 5; i < 10; i++) {
        await tx.execute(
          BLOCKS_SYNCED_RAW_TABLE.put.sql,
          blockToSyncedRowParams(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` })),
        )
      }
    })
    await observer.flush()
    expect(notifications.map(rowIds)).toEqual([['b5', 'b6'], ['b7', 'b8', 'b9']])
  })

  it('delivers every window once the interval has passed', async () => {
    await stageFive()
    const { observer, notifications } = start({
      getMaterializability: constMat('copy'), drainChunkSize: 2, backlogInvalidationIntervalMs: 0,
    })
    await observer.flush()
    expect(notifications.map(rowIds)).toEqual([['b0', 'b1'], ['b2', 'b3'], ['b4']])
  })

  it('still delivers what a failed drain had held back', async () => {
    await stageFive()
    let windows = 0
    const getMaterializability: GetMaterializability = () => {
      windows += 1
      if (windows >= 3) throw new Error('boom')
      return 'copy'
    }
    const { observer, notifications } = start({
      getMaterializability, drainChunkSize: 2, backlogInvalidationIntervalMs: 60_000, onError: () => {},
    })
    await observer.flush().catch(() => {})
    expect(notifications.map(rowIds)).toEqual([['b0', 'b1'], ['b2', 'b3']])
  })
})

describe('blocksSyncedObserver — bulk windows', () => {
  it('drains in bulk-sized windows while a hold is out, and in live ones after its release', async () => {
    const seen: SyncDrainStats[] = []
    const { observer } = start({
      getMaterializability: constMat('copy'), drainChunkSize: 2, bulkDrainChunkSize: 4,
      onDrainStats: stats => seen.push(stats),
    })
    await observer.flush()
    const stage = (from: number) => env.db.writeTransaction(async (tx) => {
      for (let i = from; i < from + 6; i++) {
        await tx.execute(
          BLOCKS_SYNCED_RAW_TABLE.put.sql,
          blockToSyncedRowParams(data({ id: `b${i}`, workspaceId: 'ws', content: `c${i}` })),
        )
      }
    })

    const release = observer.holdBulkLoad('ws')
    const nested = observer.holdBulkLoad('ws')
    nested()
    nested() // a second call releases nothing further
    await stage(0)
    await observer.flush()
    expect(seen.at(-1)).toMatchObject({ rows: 6, windows: 2 })

    release()
    await stage(6)
    await observer.flush()
    expect(seen.at(-1)).toMatchObject({ rows: 6, windows: 3 })

    // The workspace pass sizes its windows the same way.
    const again = observer.holdBulkLoad('ws')
    await observer.drainWorkspace('ws', 'all')
    expect(seen.at(-1)).toMatchObject({ source: 'workspace', rows: 12, windows: 3 })
    again()
  })
})

describe('blocksSyncedObserver — a bulk load\'s change log', () => {
  const events = () => env.db.getAll<{ block_id: string; kind: string }>(
    'SELECT block_id, kind FROM row_events ORDER BY id',
  )

  it('logs no create for a row a bulk load inserts, and logs its later changes', async () => {
    const { observer } = start({ getMaterializability: constMat('copy') })
    await observer.flush()

    const release = observer.holdBulkLoad('ws')
    await put(data({ id: 'bulk', workspaceId: 'ws', content: 'v1', updatedAt: 1 }))
    await observer.flush()
    expect(await blocks()).toEqual([{ id: 'bulk', content: 'v1' }])
    expect(await events()).toEqual([])

    // Still under the hold: an UPDATE is a change to a row this device has.
    await put(data({ id: 'bulk', workspaceId: 'ws', content: 'v2', updatedAt: 2 }))
    await observer.flush()
    expect(await events()).toEqual([{ block_id: 'bulk', kind: 'update' }])

    // The hold names a workspace: another one's arrivals are logged throughout.
    await put(data({ id: 'other', workspaceId: 'ws-other', content: 'v1', updatedAt: 1 }))
    await observer.flush()
    expect(await events()).toEqual([
      { block_id: 'bulk', kind: 'update' },
      { block_id: 'other', kind: 'create' },
    ])

    release()
    await put(data({ id: 'live', workspaceId: 'ws', content: 'v1', updatedAt: 1 }))
    await observer.flush()
    expect(await events()).toEqual([
      { block_id: 'bulk', kind: 'update' },
      { block_id: 'other', kind: 'create' },
      { block_id: 'live', kind: 'create' },
    ])
  })

  it('still logs a create for a local write that carries the bulk scope', async () => {
    // DEFENCE IN DEPTH: no ChangeScope is the bulk scope, but a scope is a
    // string an extension passes, and an unlogged local create has no undo.
    await env.db.writeTransaction(async (tx) => {
      await tx.execute(`UPDATE tx_context SET source = 'user', scope = '${syncBulkLoadScope(['ws'])}', tx_seq = 1 WHERE id = 1`)
      await tx.execute(
        `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
           created_at, updated_at, created_by, updated_by, deleted)
         VALUES ('local', 'ws', NULL, 'a0', '', '{}', '[]', 1, 1, 'u', 'u', 0)`,
      )
      await tx.execute('UPDATE tx_context SET source = NULL, scope = NULL, tx_seq = NULL WHERE id = 1')
    })
    expect(await events()).toEqual([{ block_id: 'local', kind: 'create' }])
  })

  it('logs no update for the derived columns a bulk load stamps on its own rows', async () => {
    const { observer } = start({ getMaterializability: constMat('copy') })
    const release = observer.holdBulkLoad('ws')
    await put(data({ id: 'bulk', workspaceId: 'ws' }))
    await observer.flush()
    release()

    const stamp = (scope: string | null, set: string) => writeAsSync(scope, `UPDATE blocks SET ${set} WHERE id = 'bulk'`)
    await stamp(syncBulkLoadScope(['ws']), `reference_target_id = 't1'`)
    expect(await events()).toEqual([])
    // Outside a bulk load the same stamp is an event, as it always was.
    await stamp(null, `reference_target_id = 't2'`)
    // And inside one, a change to a synced column still is.
    await stamp(syncBulkLoadScope(['ws']), `content = 'changed', reference_target_id = 't3'`)
    expect(await events()).toEqual([
      { block_id: 'bulk', kind: 'update' },
      { block_id: 'bulk', kind: 'update' },
    ])
  })

  it('logs nothing for a held row whose reference the window itself stamps', async () => {
    const { observer } = start({
      getMaterializability: constMat('copy'),
      referenceTargetLookups: () => ({ aliasTargetId: async () => null }),
    })
    const release = observer.holdBulkLoad('ws')
    await put(data({ id: 'ref', workspaceId: 'ws', content: '((t1))' }))
    await observer.flush()
    release()

    // The stamp happened, in the window's own transaction...
    expect(await env.db.get<{ reference_target_id: string | null }>(
      `SELECT reference_target_id FROM blocks WHERE id = 'ref'`,
    )).toEqual({ reference_target_id: 't1' })
    // ...and while its bulk scope was still set.
    expect(await events()).toEqual([])
  })

  it('logs a create on a live pass whatever scope was left behind', async () => {
    // DEFENCE IN DEPTH: nothing leaves a bulk scope committed, so this state is
    // written by hand.
    await env.db.execute('UPDATE tx_context SET scope = ? WHERE id = 1', [syncBulkLoadScope(['ws'])])
    const { observer } = start({ getMaterializability: constMat('copy') })
    await put(data({ id: 'live', workspaceId: 'ws' }))
    await observer.flush()
    expect(await events()).toEqual([{ block_id: 'live', kind: 'create' }])
  })

  it('leaves no exemption behind for another source-NULL write', async () => {
    const { observer } = start({ getMaterializability: constMat('copy') })
    const release = observer.holdBulkLoad('ws')
    await put(data({ id: 'bulk', workspaceId: 'ws' }))
    await observer.flush()
    release()

    expect(await env.db.get<{ scope: string | null }>('SELECT scope FROM tx_context WHERE id = 1'))
      .toEqual({ scope: null })
  })
})

describe('blocksSyncedObserver — a bulk load\'s search index', () => {
  const owed = async () => (await env.db.getAll<{ block_id: string }>(
    'SELECT block_id FROM blocks_fts_owed ORDER BY block_id',
  )).map(row => row.block_id)
  const indexed = () => env.db.getAll<{ block_id: string; workspace_id: string; content: string }>(
    'SELECT block_id, workspace_id, content FROM blocks_fts ORDER BY block_id',
  )

  /** Everything a drain derives from `blocks`, except `row_events` (a bulk
   *  load logs no creates by design) and the FTS rowid VALUES, which are
   *  allocation order. */
  const derivedState = async () => ({
    blocks: await env.db.getAll('SELECT * FROM blocks ORDER BY id'),
    aliases: await env.db.getAll('SELECT * FROM block_aliases ORDER BY block_id, alias'),
    types: await env.db.getAll('SELECT * FROM block_types ORDER BY block_id, type'),
    fts: await indexed(),
    ftsRowids: await env.db.getAll('SELECT block_id FROM blocks_fts_rowids ORDER BY block_id'),
    hits: await env.db.getAll(`SELECT block_id FROM blocks_fts WHERE blocks_fts MATCH 'para' ORDER BY block_id`),
    owed: await owed(),
  })

  /** Two arrival rounds — the second updates, tombstones and hard-deletes rows
   *  the first inserted — drained with or without a hold on 'ws'. */
  const drainArrivals = async (hold: boolean) => {
    const seen: SyncDrainStats[] = []
    const { observer } = start({ getMaterializability: constMat('copy'), onDrainStats: s => seen.push(s) })
    await observer.flush()
    const release = hold ? observer.holdBulkLoad('ws') : () => {}
    await env.db.writeTransaction(async (tx) => {
      const rows = [
        data({ id: 'page', workspaceId: 'ws', content: 'para page', properties: { alias: ['Page'], types: ['page'] } }),
        data({ id: 'kid', workspaceId: 'ws', parentId: 'page', content: 'para child' }),
        data({ id: 'empty', workspaceId: 'ws', parentId: 'page', content: '' }),
        data({ id: 'tomb', workspaceId: 'ws', parentId: 'page', content: 'para gone', deleted: true }),
        data({ id: 'edited', workspaceId: 'ws', parentId: 'page', content: 'para v1' }),
        data({ id: 'removed', workspaceId: 'ws', parentId: 'page', content: 'para removed' }),
        data({ id: 'other', workspaceId: 'ws-other', content: 'para elsewhere' }),
      ]
      for (const row of rows) await tx.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, blockToSyncedRowParams(row))
    })
    await observer.flush()
    await put(data({ id: 'edited', workspaceId: 'ws', parentId: 'page', content: 'para v2', updatedAt: 2 }))
    await put(data({ id: 'kid', workspaceId: 'ws', parentId: 'page', content: 'para child', deleted: true, updatedAt: 2 }))
    await del('removed')
    await observer.flush()
    release()
    observer.dispose()
    return { state: await derivedState(), deferredEntries: seen.reduce((n, s) => n + s.deferredIndexEntries, 0) }
  }

  it('leaves blocks and everything derived from it as a drain without the hold does', async () => {
    const live = await drainArrivals(false)
    expect(live.deferredEntries).toBe(0)
    await resetTestDb(env.db)
    const bulk = await drainArrivals(true)
    // The deferral engaged — every 'ws' insert of the first round — so the
    // equality below is the build's doing, not the per-row trigger's.
    expect(bulk.deferredEntries).toBe(6)
    expect(bulk.state).toEqual(live.state)
    expect(bulk.state.hits.length).toBeGreaterThan(0)
  })

  it('records what it defers in the window that inserts it, for the held workspace only', async () => {
    await put(data({ id: 'held', workspaceId: 'ws', content: 'para held' }))
    await put(data({ id: 'other', workspaceId: 'ws-other', content: 'para other' }))
    await drainStagingWindowOnce(env.db, { getMaterializability: constMat('copy'), getCek: noKey }, { bulkLoadWorkspaceIds: ['ws'] })
    expect(await owed()).toEqual(['held'])
    expect(await indexed()).toEqual([{ block_id: 'other', workspace_id: 'ws-other', content: 'para other' }])
    expect(await stagedViewGapReason(env.db)).toBe(DEFERRED_SEARCH_INDEX_GAP_REASON)

    expect(await buildDeferredSearchIndex(env.db)).toBe(1)
    expect(await owed()).toEqual([])
    expect((await indexed()).map(row => row.block_id)).toEqual(['held', 'other'])
    expect(await stagedViewGapReason(env.db)).toBeNull()
  })

  it('indexes the workspace pass a hold covers before the pass resolves', async () => {
    const { observer } = start({ getMaterializability: constMat('defer') })
    await put(data({ id: 'b1', workspaceId: 'ws', content: 'para one' }))
    await observer.flush()
    expect(await blocks()).toEqual([])
    observer.dispose()

    const unlocked = start({ getMaterializability: constMat('copy') })
    const release = unlocked.observer.holdBulkLoad('ws')
    await unlocked.observer.drainWorkspace('ws', 'all')
    release()
    expect(await owed()).toEqual([])
    expect(await indexed()).toEqual([{ block_id: 'b1', workspace_id: 'ws', content: 'para one' }])
  })

  it('builds each owed row as it is now, not as it was inserted', async () => {
    const bulk = syncBulkLoadScope(['ws'])
    for (const id of ['edited', 'tombstoned', 'removed', 'reinserted']) {
      await writeAsSync(bulk, INSERT_BLOCK_SQL, blockToRowParams(data({ id, workspaceId: 'ws', content: `para ${id}` })))
    }
    // Changes after the deferred insert, before the build. The edit is indexed
    // by `blocks_fts_update`, so the build must not index it a second time.
    await writeAsSync(null, `UPDATE blocks SET content = 'para edited v2' WHERE id = 'edited'`)
    await writeAsSync(null, `UPDATE blocks SET deleted = 1 WHERE id = 'tombstoned'`)
    await writeAsSync(null, `DELETE FROM blocks WHERE id IN ('removed', 'reinserted')`)
    await writeAsSync(bulk, INSERT_BLOCK_SQL, blockToRowParams(data({ id: 'reinserted', workspaceId: 'ws', content: 'para again' })))
    expect(await owed()).toEqual(['edited', 'reinserted', 'reinserted', 'removed', 'tombstoned'])

    expect(await buildDeferredSearchIndex(env.db)).toBe(5)
    expect(await indexed()).toEqual([
      { block_id: 'edited', workspace_id: 'ws', content: 'para edited v2' },
      { block_id: 'reinserted', workspace_id: 'ws', content: 'para again' },
    ])
    // A rowid for every row that exists, tombstones included, as the per-row
    // trigger allocates them.
    expect(await env.db.getAll('SELECT block_id FROM blocks_fts_rowids ORDER BY block_id')).toEqual([
      { block_id: 'edited' }, { block_id: 'reinserted' }, { block_id: 'tombstoned' },
    ])
  })

  it('builds in chunks, each clearing only the entries it indexed, rowids in arrival order', async () => {
    // Not id order: FTS5 keys its doclists by rowid, and the per-row trigger
    // hands rowids out as rows arrive.
    const arrival = ['d', 'a', 'e', 'b', 'c']
    for (const id of arrival) {
      await writeAsSync(syncBulkLoadScope(['ws']), INSERT_BLOCK_SQL,
        blockToRowParams(data({ id, workspaceId: 'ws', content: `para ${id}` })))
    }
    expect(await buildDeferredSearchIndex(env.db, 2)).toBe(5)
    expect(await owed()).toEqual([])
    expect((await env.db.getAll<{ block_id: string }>(
      'SELECT block_id FROM blocks_fts ORDER BY rowid',
    )).map(row => row.block_id)).toEqual(arrival)
  })

  it('still builds what committed windows deferred when a later step fails the drain', async () => {
    let failing = false
    const { observer } = start({
      getMaterializability: constMat('copy'), bulkDrainChunkSize: 1,
      onError: () => {},
      getInvalidationRules: () => { if (failing) throw new Error('boom'); return [] },
    })
    await observer.flush()
    const release = observer.holdBulkLoad('ws')
    await put(data({ id: 'b1', workspaceId: 'ws', content: 'para one' }))
    await put(data({ id: 'b2', workspaceId: 'ws', content: 'para two' }))
    failing = true
    // Window 1 commits b1, then its invalidation throws.
    await expect(observer.flush()).rejects.toThrow('boom')
    release()
    expect(await blocks()).toEqual([{ id: 'b1', content: 'para one' }])
    expect(await owed()).toEqual([])
    expect(await indexed()).toEqual([{ block_id: 'b1', workspace_id: 'ws', content: 'para one' }])
  })

  it('pays a debt a dead process left, at the next boot, before anything reads', async () => {
    // A committed bulk window whose drain never reached its build: the state
    // a crash leaves, written by hand.
    await writeAsSync(syncBulkLoadScope(['ws']), INSERT_BLOCK_SQL,
      blockToRowParams(data({ id: 'orphan', workspaceId: 'ws', content: 'para orphan' })))
    expect(await owed()).toEqual(['orphan'])
    expect(await indexed()).toEqual([])

    await initializeClientDatabase(env.db, 'node', { scheduleAnalyzeCheck: () => {} })
    expect(await owed()).toEqual([])
    expect(await indexed()).toEqual([{ block_id: 'orphan', workspace_id: 'ws', content: 'para orphan' }])
  })
})
