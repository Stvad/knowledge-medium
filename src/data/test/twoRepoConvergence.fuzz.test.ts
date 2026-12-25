// @vitest-environment node
/**
 * Two-device sync-convergence fuzzer (issue #372 Batch 3, final item) —
 * see `src/test/fuzz.ts` for the smoke/deep tier mechanics.
 *
 * Two REAL Repos over two REAL `@powersync/node` databases, connected by
 * `createFakeSyncServer` (`./fakeSyncServer.ts` — the migrations'
 * monotonic-clamp / insert-or-touch / patch-RPC semantics, cited there).
 * Random interleaved kernel-mutator sequences run on device A and device
 * B with random sync points; after a final quiescing round-trip, both
 * devices' `blocks` tables and the server's rows must agree on every
 * column oracle 1 below compares. What that excludes, and why, is stated
 * there and not restated here — `expectQuiescedAndConverged` is the one
 * place the answer lives in code.
 *
 * The sync plumbing on each side is the REAL code, not a reimplementation:
 *  - upload: `__runUploadLoopForTest` (`src/services/powersync.ts`) — the
 *    production collect → compact (`compactBlockCrudEntries`, incl. the
 *    same-tx PUT+PATCH fusion) → `applyCompactedBlockOperations` pipeline,
 *    with the fake server plugged into the injectable `BlockUploadSink`
 *    seam and real `transaction.complete()` draining `ps_crud`.
 *  - download: the fake server writes `blocks_synced` via
 *    `BLOCKS_SYNCED_RAW_TABLE.put` (verbatim rows, exactly what PowerSync
 *    does — sync-config selects all 13 columns untransformed), firing the
 *    real change-capture queue triggers.
 *  - materialize: the test's `drain()` calls the shared
 *    `drainStagingWindowOnce` helper (`syncObserver/test/harness.ts`, also
 *    used by `materializeStateful.fuzz.test.ts`) — mirrors `drainQueueOnce`'s
 *    single-window core (`syncObserver/observer.ts:186-220` — queue read,
 *    latest-op-per-id dedup, `materializeStagingRows`, consume seqs) — and
 *    then runs the production cache/handle invalidation
 *    (`applySyncInvalidation`) exactly like the observer's `applyOutcome`
 *    (`observer.ts:167-172`) — the observer itself stays off because its
 *    `onChange`/throttle auto-drain timers are wall-clock-nondeterministic
 *    and would break fc replay/shrinking (same reasoning as
 *    `materializeStateful.fuzz.test.ts`).
 *
 * Oracles:
 *  1. CONVERGENCE — after quiescing (upload both, deliver+drain both, ×3
 *     rounds: the first drains uploads, the second delivers the resulting
 *     echoes, the third proves a fixpoint), `blocks` on A == `blocks` on B
 *     == the server's rows, every synced column, ordered by id. Also both
 *     `ps_crud` queues empty, both change queues empty, both delivery
 *     cursors at the server version.
 *     And on each device, every cached row == its row on disk: open views
 *     render from the cache, and an edit made from a stale one replaces the
 *     newer text everywhere.
 *  2. No illegal errors: ops may throw the usual domain rejections for
 *     incoherent combinations (`assertLegalKernelRejection`), which sync
 *     interleavings make MORE reachable (op targeting a block the other
 *     device tombstoned, merge into a synced-away subtree, ...). Anything
 *     else — including the fake server's P0002 missing-patch-target and
 *     unexpected-hard-DELETE throws, and any upload rejection recorded by
 *     `recordRejection` — is a bug.
 *
 * Deliberately NOT asserted (accepted sync-universe anomalies — the
 * consistency-audit plugin flags them for repair; they are NOT
 * convergence failures):
 *  - structural cycles: concurrent moves (A: X under Y; B: Y under X)
 *    LWW-merge per row into a parent cycle — production detects via the
 *    §4.7 cycle-scan telemetry, it does not prevent it;
 *  - live orphans: A deletes parent P while B creates a child under P.
 *  So the structural sweeps from `fuzzKernelHarness` stay OUT of this
 *  suite: both devices converging to the same (possibly cyclic/orphaned)
 *  graph IS the property here.
 *
 * FIRST FIND (fixed, no longer red): this suite's first deep run found
 * issue #381 — a content-changing patch merged onto a drifted base could
 * produce a server stamp EQUAL to the patch author's local stamp (the +1
 * bump only cleared the old server stamp, not the author's proposed
 * stamp), so the author's echo equal-stamp-skipped and that device
 * permanently missed the other device's merged-under edit. Keeping the
 * convergence property strict rather than relaxing it to green is what
 * held the bug visible until the base-version protocol fix landed (PR
 * #525).
 *
 * SECOND FIND (fixed): issue #1163 — the same skip, reached through a
 * stamp the server never issued. The UN-drifted path future-clamps an
 * author's proposal before flooring it, so it can ack A's write BELOW the
 * stamp A keeps locally (I3's local bump gets there with no clock skew);
 * a later drifted bump can then land exactly on A's stamp while carrying
 * B's columns. Equal stamps were never proof of an equal row — the server
 * merges each column on its own — so the drain now skips only a row that
 * is identical (`localHoldsStagedRow`, reconcile.ts). The pinned
 * counterexamples below hold both the content (#1163) and the display
 * stamp (#1162) shape of it. A NEW red is one whose counterexample is
 * neither of these finds.
 *
 * undo/redo are excluded from the op set (per-workspace managers have no
 * cross-device meaning). A separate door, still only latent: every
 * reachable kernel PATCH changes at least one content column (the
 * `updatePatchChangesBlock` no-op gate, `txEngine.ts:94-109` — a
 * metadata-only `tx.update` returns before any write or upload), so the
 * server always +1-bumps past `old.updated_at` for a content-changing
 * patch. A future harness op emitting a metadata-only PATCH would open a
 * floor without a bump, distinct from both #381 and #1163.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard } from '@/test/fuzz'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import {
  applyKernelOp,
  assertLegalKernelRejection,
  idSelArb,
  kernelOpArb,
  sweepDerivedIndexes,
  type KernelOpSpec,
} from '@/data/test/fuzzKernelHarness'
import { createFakeSyncServer, type FakeSyncServer } from '@/data/test/fakeSyncServer'
import {
  __applyCompactedBlockOperationsForTest,
  __runUploadLoopForTest,
} from '@/services/powersync'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate.js'
import { constMat, drainStagingWindowOnce, noKey } from '@/data/internals/syncObserver/test/harness.js'
import { ChangeScope } from '@/data/api'
import { BLOCK_STORAGE_COLUMNS, parseBlockRow, type BlockRow } from '@/data/blockSchema'
import type { Repo } from '@/data/repo'
import type { BlockCache } from '@/data/blockCache'

const WS = 'ws-1'
const ROOT = 'root'

// ──── per-case device wiring ────

interface Device {
  db: TestDb['db']
  repo: Repo
  cache: BlockCache
  /** Known ids this device can target; index 0 is ROOT (pickNonRoot skips it). */
  pool: string[]
  /** Server-version delivery cursor. */
  cursor: number
}

const materializeDeps = { getMaterializability: constMat('copy'), getCek: noKey }

/** Single-window queue drain + production invalidation, via the shared
 *  `drainStagingWindowOnce` helper — see the module docblock for why this
 *  replicates `drainQueueOnce`'s core instead of starting the
 *  (timer-driven) observer. */
const drain = async (device: Device): Promise<void> => {
  const outcome = await drainStagingWindowOnce(device.db, materializeDeps)
  if (outcome === null) return
  // Production pairing (observer.ts:167-172): every materialize window is
  // followed by the LWW cache write + handle invalidation, so the repo's
  // cache/handles never go stale against the sync-applied rows.
  applySyncInvalidation(device.cache, device.repo.handleStore, outcome.snapshots, [])
}

/** Rebuild the device's target pool from its materialized `blocks` table
 *  (ROOT pinned at index 0 — `pickNonRootFromPools` convention). Includes
 *  tombstones and locally-created rows alike: incoherent targets are
 *  legal-rejection fodder, same as repoMutators. */
const refreshPool = async (device: Device): Promise<void> => {
  const rows = await device.db.getAll<{ id: string }>(
    'SELECT id FROM blocks WHERE id != ? ORDER BY id', [ROOT],
  )
  device.pool = [ROOT, ...rows.map(r => r.id)]
}

const upload = async (device: Device, server: FakeSyncServer, rejections: unknown[]): Promise<void> => {
  await __runUploadLoopForTest(
    device.db,
    {
      applyOperations: (database, ops) =>
        __applyCompactedBlockOperationsForTest(database, ops, {
          createRows: rows => server.createRows(rows),
          applyPatches: patches => server.applyPatches(patches),
          deleteRow: id => server.deleteRow(id),
        }),
      recordRejection: async (_db, _tx, error) => { rejections.push(error) },
    },
    new Map(),
  )
}

/** Stage without draining, as a drain running behind the sync stream sees it.
 *  Holds while an upload is queued, as PowerSync's core does
 *  (`writeCheckpointGate.test.ts`). */
const stage = async (device: Device, server: FakeSyncServer): Promise<void> => {
  if ((await device.db.getAll('SELECT id FROM ps_crud LIMIT 1')).length > 0) return
  device.cursor = await server.deliverTo(device.db, device.cursor)
}

const deliverAndDrain = async (device: Device, server: FakeSyncServer): Promise<void> => {
  device.cursor = await server.deliverTo(device.db, device.cursor)
  await drain(device)
  await refreshPool(device)
}

// ──── the property ────

type Step =
  | { kind: 'op'; device: 0 | 1; op: KernelOpSpec }
  | { kind: 'upload'; device: 0 | 1 }
  | { kind: 'deliver'; device: 0 | 1 }
  | { kind: 'stage'; device: 0 | 1 }
  | { kind: 'drain'; device: 0 | 1 }
  /** A create at an id both devices derive, as an importer makes it. */
  | { kind: 'createShared'; device: 0 | 1; id: string }
  | { kind: 'roundTrip' }

const opSelArb = idSelArb({ pools: 1 })
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({
    kind: fc.constant('op' as const),
    device: fc.constantFrom(0 as const, 1 as const),
    op: kernelOpArb(opSelArb, { exclude: ['undo', 'redo'] }),
  }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('upload' as const), device: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 2, arbitrary: fc.record({ kind: fc.constant('deliver' as const), device: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('stage' as const), device: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('drain' as const), device: fc.constantFrom(0 as const, 1 as const) }) },
  { weight: 1, arbitrary: fc.record({
    kind: fc.constant('createShared' as const),
    device: fc.constantFrom(0 as const, 1 as const),
    id: fc.constantFrom('shared-1', 'shared-2'),
  }) },
  { weight: 1, arbitrary: fc.record({ kind: fc.constant('roundTrip' as const) }) },
)

const caseArb = fc.record({
  steps: fc.array(stepArb, { minLength: 1, maxLength: 30 }),
  prngSeed: fc.integer({ min: 1, max: 2 ** 31 - 2 }),
  aheadMs: fc.constantFrom(0, 1_000_000),
})

let dbA: TestDb
let dbB: TestDb
beforeAll(async () => {
  dbA = await createTestDb()
  dbB = await createTestDb()
})
afterAll(async () => {
  await dbA.cleanup()
  await dbB.cleanup()
})

/** Interrupt-barrier + Math.random pin (order-key jitter in the mutators)
 *  — `statefulFuzzGuard`, docs/fuzzing.md §6. */
const guard = statefulFuzzGuard()

// Derived from BLOCK_STORAGE_COLUMNS (not hand-duplicated) so a future 14th
// synced column is automatically compared instead of silently skipped.
const BLOCK_COLUMN_NAMES = BLOCK_STORAGE_COLUMNS.map(c => c.name)
const allBlockColumns = (db: TestDb['db']) =>
  db.getAll<Record<string, unknown>>(`SELECT ${BLOCK_COLUMN_NAMES.join(', ')} FROM blocks ORDER BY id`)

interface Universe {
  server: FakeSyncServer
  devices: readonly [Device, Device]
  rejections: unknown[]
}

/** Two reset devices sharing one ROOT-seeded workspace and one fake server —
 *  the starting state of both the property and the pinned counterexamples
 *  below, so the two cannot drift apart on how the universe is wired. Device
 *  A's clock leads B's by `aheadMs`. */
const setUpTwoDevices = async ({ aheadMs = 0 }: { aheadMs?: number } = {}): Promise<Universe> => {
  await resetTestDb(dbA.db)
  await resetTestDb(dbB.db)

  // Server clock strictly ahead of both device clocks (1.8e12 vs 1.7e12)
  // and monotonic (see fakeSyncServer.ts on why the fake requires a
  // monotonic clock at all). This does NOT keep the future-clamp quiet:
  // I3's local bump can still carry a device's own stamp past server-now,
  // which is the first step of #1163 (SECOND FIND in the docblock).
  let serverClock = 1_800_000_000_000
  const server = createFakeSyncServer({ now: () => ++serverClock })
  const rejections: unknown[] = []

  const mkDevice = (db: TestDb['db'], tag: 'a' | 'b'): Device => {
    let idCursor = 0
    let time = 1_700_000_000_000 + (tag === 'a' ? aheadMs : 0)
    const { repo, cache } = createTestRepo({
      db,
      now: () => ++time,
      user: { id: `user-${tag}` },
      // Distinct per-device id generators — two createTestRepo defaults
      // would mint COLLIDING gen-* ids (createTestRepo.ts caveat). Both
      // `now` counters starting at 1.7e12 (when A does not lead) is deliberate:
      // cross-device stamp coincidences on the same row are the
      // interesting LWW inputs — and they DO reach divergent content at an
      // equal stamp here (#1163, SECOND FIND in the docblock).
      newId: () => `${tag}-gen-${++idCursor}`,
    })
    repo.setActiveWorkspaceId(WS)
    return { db, repo, cache, pool: [ROOT], cursor: 0 }
  }
  const devices = [mkDevice(dbA.db, 'a'), mkDevice(dbB.db, 'b')] as const

  // Seed: ROOT is created on device A and synced everywhere before the
  // random steps — both devices then share one workspace-rooted tree.
  await devices[0].repo.tx(async tx => {
    await tx.create({ id: ROOT, workspaceId: WS, parentId: null, orderKey: 'a0' })
  }, { scope: ChangeScope.BlockDefault })
  await upload(devices[0], server, rejections)
  for (const device of devices) await deliverAndDrain(device, server)

  return { server, devices, rejections }
}

/** Upload both, deliver+drain both, ×3 — oracle 1's quiescing rounds. */
const quiesce = async ({ server, devices, rejections }: Universe): Promise<void> => {
  for (let round = 0; round < 3; round++) {
    for (const device of devices) await upload(device, server, rejections)
    for (const device of devices) await deliverAndDrain(device, server)
  }
}

/**
 * Oracle 1, in full: the fixpoint held, and every row agrees on every synced
 * column. ONE owner, called by the property and by the pinned counterexamples
 * below, so the two cannot come to mean different things by "converged".
 *
 * Returns the compared rows so a caller can go on to inspect one of them.
 */
const expectQuiescedAndConverged = async (
  { server, devices, rejections }: Universe,
): Promise<{
  rowsA: Array<Record<string, unknown>>
  rowsB: Array<Record<string, unknown>>
  rowsServer: Array<Record<string, unknown>>
}> => {
  expect(rejections, 'no upload may be quarantined in this universe').toEqual([])
  for (const device of devices) {
    expect(
      await device.db.getAll('SELECT id FROM ps_crud'),
      'upload queue drained at quiescence',
    ).toEqual([])
    expect(
      await device.db.getAll('SELECT seq FROM blocks_synced_changes'),
      'staging change queue drained at quiescence',
    ).toEqual([])
    expect(device.cursor, 'delivery cursor caught up to the server version').toBe(server.version())
  }

  // Sync-materialization is a different write shape than kernel txs and
  // could desync a trigger-maintained derived index (block_references/
  // block_aliases/block_types/blocks_fts) while the column comparison
  // below stays green. Reuse repoMutators' sweep (workspace-agnostic
  // recompute — see its docblock in fuzzKernelHarness.ts — so it
  // transfers unchanged to this suite's one-workspace, ROOT-pinned pool).
  for (const device of devices) await sweepDerivedIndexes(device.db)

  const [rowsA, rowsB] = [await allBlockColumns(dbA.db), await allBlockColumns(dbB.db)]
  const rowsServer = server.rows()
  expect(rowsA, 'device A == device B after quiescence').toEqual(rowsB)
  expect(rowsA, 'devices == server ground truth after quiescence').toEqual(rowsServer)
  for (const device of devices) {
    const onDisk = (await device.db.getAll<BlockRow>('SELECT * FROM blocks ORDER BY id')).map(parseBlockRow)
    const cached = onDisk.filter(row => device.cache.hasSnapshot(row.id))
    expect(cached.map(row => device.cache.getSnapshot(row.id)), 'cache == disk after quiescence').toEqual(cached)
  }
  return { rowsA, rowsB, rowsServer }
}

const applySteps = async (
  { server, devices, rejections }: Universe,
  steps: readonly Step[],
): Promise<void> => {
  for (const step of steps) {
    switch (step.kind) {
      case 'op': {
        const device = devices[step.device]
        try {
          const created = await applyKernelOp(device.repo, step.op, [device.pool])
          for (const { id } of created) device.pool.push(id)
        } catch (e) {
          assertLegalKernelRejection(e, `${JSON.stringify(step.op)} on device ${step.device}`)
        }
        break
      }
      case 'upload':
        await upload(devices[step.device], server, rejections)
        break
      case 'deliver':
        await deliverAndDrain(devices[step.device], server)
        break
      case 'stage':
        await stage(devices[step.device], server)
        break
      case 'drain':
        await drain(devices[step.device])
        await refreshPool(devices[step.device])
        break
      case 'createShared': {
        const { repo, db, pool } = devices[step.device]
        if (await db.getOptional('SELECT 1 FROM blocks WHERE id = ?', [step.id])) break
        try {
          await repo.tx(async tx => {
            await tx.create({ id: step.id, workspaceId: WS, parentId: ROOT, orderKey: 'a5', content: 'imported' })
          }, { scope: ChangeScope.BlockDefault })
          pool.push(step.id)
        } catch (e) {
          assertLegalKernelRejection(e, `${JSON.stringify(step)} on device ${step.device}`)
        }
        break
      }
      case 'roundTrip':
        for (const device of devices) await upload(device, server, rejections)
        for (const device of devices) await deliverAndDrain(device, server)
        break
    }
  }
}

const runCase = async ({ steps, aheadMs }: { steps: readonly Step[]; aheadMs: number }): Promise<void> => {
  const universe = await setUpTwoDevices({ aheadMs })
  await applySteps(universe, steps)

  // No step above generates work spontaneously — materialize writes are
  // source-NULL so they never re-enter ps_crud — so `quiesce`'s three rounds
  // strictly suffice; the assertions below prove it.
  await quiesce(universe)

  await expectQuiescedAndConverged(universe)
}

describe('two-repo sync convergence (issue #372 Batch 3)', () => {
  it('interleaved mutator sequences with random sync points converge to identical state', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, ({ steps, prngSeed, aheadMs }) =>
        guard.run(prngSeed, () => runCase({ steps, aheadMs }))),
      fuzzParams(8),
    )
  }, fuzzTestTimeout())
})

/** Shrunk counterexamples of the SECOND FIND (docblock), one per column the
 *  stranded stamp hid. Only ROOT matters in both: both devices split it, so
 *  both hold it at one server version; then each rewrites it. A's burst is
 *  compacted into ONE patch whose ack the un-drifted path clamps below A's
 *  local stamp, and B's drifted patch then lands exactly on that stamp. */
const COLLISION_CASES: ReadonlyArray<{
  issue: string
  /** The column A's stale row disagrees with the server on at the collision. */
  column: string
  prngSeed: number | null
  steps: readonly Step[]
}> = [
  {
    issue: '#1163',
    column: 'content',
    prngSeed: 1,
    steps: [
      { kind: 'op', device: 0, op: { op: 'split', id: { pool: 0, idx: 0 }, before: '', after: ' ' } },
      { kind: 'op', device: 1, op: { op: 'split', id: { pool: 0, idx: 0 }, before: '', after: ' ' } },
      { kind: 'roundTrip' },
      { kind: 'op', device: 0, op: { op: 'setReferences', id: { pool: 0, idx: 0 }, refs: [{ target: { pool: 0, idx: 0 }, aliased: false, prop: false }] } },
      { kind: 'op', device: 1, op: { op: 'setContent', id: { pool: 0, idx: 0 }, content: '' } },
      { kind: 'op', device: 0, op: { op: 'setContent', id: { pool: 0, idx: 0 }, content: '!' } },
      { kind: 'op', device: 0, op: { op: 'indent', id: { pool: 0, idx: 0 } } },
    ],
  },
  {
    issue: '#1162',
    column: 'user_updated_at',
    prngSeed: null,
    steps: [
      { kind: 'op', device: 0, op: { op: 'split', id: { pool: 0, idx: 0 }, before: '', after: ' ' } },
      { kind: 'op', device: 1, op: { op: 'split', id: { pool: 0, idx: 0 }, before: '', after: ' ' } },
      { kind: 'roundTrip' },
      { kind: 'op', device: 0, op: { op: 'setReferences', id: { pool: 0, idx: 0 }, refs: [{ target: { pool: 0, idx: 0 }, aliased: false, prop: false }] } },
      { kind: 'op', device: 1, op: { op: 'setContent', id: { pool: 0, idx: 0 }, content: '' } },
      { kind: 'op', device: 0, op: { op: 'setContent', id: { pool: 0, idx: 0 }, content: '' } },
    ],
  },
]

const rootOf = (rows: ReadonlyArray<Record<string, unknown>>) => rows.find(row => row.id === ROOT)!

describe('two-repo sync convergence — a peer write landing on a stamp the server never issued', () => {
  it.each(COLLISION_CASES)('$issue: A converges on the $column B wrote under A\'s own stamp', async ({ column, prngSeed, steps }) => {
    await guard.run(prngSeed, async () => {
      const universe = await setUpTwoDevices()
      const { server, devices: [a, b], rejections } = universe
      await applySteps(universe, steps)

      // The collision, asserted rather than assumed: with both patches in and
      // nothing delivered yet, A's row carries the server's version stamp but
      // not the server's row. Were the stamps to stop colliding, this case would
      // pass without ever reaching the equal-stamp decision it exists to pin.
      await upload(a, server, rejections)
      await upload(b, server, rejections)
      const localRoot = rootOf(await allBlockColumns(a.db))
      const serverRoot = rootOf(server.rows())
      expect(localRoot.updated_at, "A holds the server's version for ROOT").toBe(serverRoot.updated_at)
      expect(localRoot[column], `A's ${column} is not the server's`).not.toEqual(serverRoot[column])

      await quiesce(universe)
      await expectQuiescedAndConverged(universe)

      // Disk is not enough: the in-memory cache gate saw the same equal stamp,
      // and an open view of ROOT renders from the cache.
      const cached = a.cache.getSnapshot(ROOT)
      expect(cached, 'ROOT is cached on A').toBeDefined()
      expect(cached!.updatedAt).toBe(serverRoot.updated_at)
      expect(cached!.content, "A's cached ROOT shows the server's content").toBe(rootOf(server.rows()).content)
      expect(cached!.userUpdatedAt, "A's cached ROOT shows the server's display stamp")
        .toBe(rootOf(server.rows()).user_updated_at)
    })
  })
})

// Non-fuzz pin of the insert-or-TOUCH branch (fakeSyncServer.ts, mirroring
// apply_block_creates' ON CONFLICT DO UPDATE). The property reaches it through
// `createShared`; this exercises the #244 phantom-reconcile mechanism directly.
describe('fakeSyncServer — insert-or-TOUCH canary (issue #244 phantom-reconcile)', () => {
  it('createRows for an existing id preserves content, bumps the version, and re-delivers on the next deliverTo', async () => {
    let serverClock = 1_800_000_000_000
    const server = createFakeSyncServer({ now: () => ++serverClock })
    const original = {
      id: 'canary', workspace_id: WS, parent_id: null, order_key: 'a0',
      content: 'original', properties_json: '{}', references_json: '[]',
      created_at: 1_700_000_000_000, updated_at: 1_700_000_000_000,
      user_updated_at: 1_700_000_000_000, created_by: 'user-a', updated_by: 'user-a',
      deleted: false,
    }
    await server.createRows([original])
    const versionAfterInsert = server.version()

    // A racing create for the SAME id (a different device that lost the
    // race) — the server must preserve the original row, not overwrite it.
    await server.createRows([{ ...original, content: 'racing-client-content', updated_by: 'user-b' }])
    expect(server.version(), 'insert-or-TOUCH still bumps the version (a WAL write, even though no column changed)')
      .toBeGreaterThan(versionAfterInsert)
    expect(
      server.rows().find(r => r.id === 'canary')?.content,
      'the touch discards the racing content — the server row is untouched',
    ).toBe('original')

    // Redelivery: a device whose cursor was already caught up to the
    // pre-touch version must still receive the row on the next deliverTo —
    // the WAL-write echo the #244 fix exists to produce, so the racing
    // client's local phantom gets reconciled against the authoritative row.
    const testDb = await createTestDb()
    try {
      const cursor = await server.deliverTo(testDb.db, versionAfterInsert)
      expect(cursor).toBe(server.version())
      const delivered = await testDb.db.getAll<{ id: string; content: string }>(
        'SELECT id, content FROM blocks_synced WHERE id = ?', ['canary'],
      )
      expect(delivered).toEqual([{ id: 'canary', content: 'original' }])
    } finally {
      await testDb.cleanup()
    }
  })
})
