// @vitest-environment node
/**
 * Deterministic two-device pins for issue #381 — the base-version ("did the
 * server row drift under this edit?") protocol.
 *
 * The two-repo FUZZER (`twoRepoConvergence.fuzz.test.ts`) is what FOUND #381,
 * but it reaches these shapes only by luck: the contended interleavings depend
 * on the generated step order, and the coincident-value variant below needs two
 * devices to write the SAME value to the same column, which no generator aims
 * for. These are the hand-built cases, so a regression names itself instead of
 * showing up as a random seed months later.
 *
 * Same wiring as the fuzzer (the real code end to end, not a reimplementation):
 * `__runUploadLoopForTest` → `compactBlockCrudEntries` (incl. the base
 * keep-first rule) → `applyCompactedBlockOperations` → `createFakeSyncServer`
 * (the migrations' clamp/floor/drift-bump semantics) → `blocks_synced` →
 * `drainStagingWindowOnce` → `decideStagingRow`.
 *
 * Device A's clock runs AHEAD of device B's. That is the precondition for #381,
 * not incidental: the bug needs the second editor's proposed stamp to already
 * exceed `old_server_stamp + 1`, so the old content bump's `greatest()` returned
 * the author's own stamp unchanged and the echo looked like "my own write came
 * back". With equal clocks the old code accidentally did the right thing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo, type CreateTestRepoOptions } from '@/data/test/createTestRepo'
import {
  createFakeSyncServer,
  MAX_TRUSTED_SKEW_MS,
  type FakeSyncServer,
} from '@/data/test/fakeSyncServer'
import {
  __applyCompactedBlockOperationsForTest,
  __compactBlockCrudEntriesForTest,
  __runUploadLoopForTest,
} from '@/services/powersync'
import { UpdateType } from '@powersync/common'
import { crudEntry } from '@/data/test/crudEntry'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate.js'
import { constMat, drainStagingWindowOnce, noKey } from '@/data/internals/syncObserver/test/harness.js'
import { ChangeScope } from '@/data/api'
import type { MaterializeOutcome } from '@/data/internals/syncObserver/materialize.js'
import type { Repo } from '@/data/repo'
import type { BlockCache } from '@/data/blockCache'
import { referencesDataExtension } from '@/plugins/references/dataExtension.js'

const WS = 'ws-1'
const ROOT = 'root'
const TARGET = 'shared-block'

interface Device {
  db: TestDb['db']
  repo: Repo
  cache: BlockCache
  cursor: number
}

const materializeDeps = { getMaterializability: constMat('copy'), getCek: noKey }

const upload = async (device: Device, server: FakeSyncServer): Promise<void> => {
  const rejections: unknown[] = []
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
  expect(rejections, 'no upload may be quarantined in these scenarios').toEqual([])
}

/** Stage everything new on the device, for a later {@link drain}. */
const deliver = async (device: Device, server: FakeSyncServer): Promise<void> => {
  device.cursor = await server.deliverTo(device.db, device.cursor)
}

/** Materialize one window, returning the drain outcome so a test can assert WHY
 *  a row did or didn't land. */
const drain = async (device: Device): Promise<MaterializeOutcome | null> => {
  const outcome = await drainStagingWindowOnce(device.db, materializeDeps)
  if (outcome) applySyncInvalidation(device.cache, device.repo.handleStore, outcome.snapshots, [])
  return outcome
}

const deliverAndDrain = async (device: Device, server: FakeSyncServer) => {
  await deliver(device, server)
  return drain(device)
}

interface RowShape {
  content: string
  properties_json: string
  deleted: number
  updated_at: number
}

const readRow = async (device: Device, id: string): Promise<RowShape | null> =>
  device.db.getOptional<RowShape>(
    'SELECT content, properties_json, deleted, updated_at FROM blocks WHERE id = ?', [id],
  )

const serverRow = (server: FakeSyncServer, id: string) =>
  server.rows().find(row => row.id === id)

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

/** Two devices sharing one server, with TARGET already created and synced
 *  everywhere. Device A's clock leads B's by ~500s (see the module docblock). */
const setup = async (extensions: CreateTestRepoOptions['extensions'] = []) => {
  await resetTestDb(dbA.db)
  await resetTestDb(dbB.db)

  // Server clock strictly ahead of both device clocks and monotonic, so the
  // future-clamp stays quiet and these tests only exercise floor/drift.
  let serverClock = 1_800_000_000_000
  const server = createFakeSyncServer({ now: () => ++serverClock })

  const mkDevice = (db: TestDb['db'], tag: 'a' | 'b', clockStart: number): Device => {
    let time = clockStart
    let idCursor = 0
    const { repo, cache } = createTestRepo({
      db,
      user: { id: `user-${tag}` },
      now: () => ++time,
      newId: () => `${tag}-gen-${++idCursor}`,
      extensions,
    })
    repo.setActiveWorkspaceId(WS)
    return { db, repo, cache, cursor: 0 }
  }
  const a = mkDevice(dbA.db, 'a', 1_700_000_500_000)
  const b = mkDevice(dbB.db, 'b', 1_700_000_000_000)

  await a.repo.tx(async tx => {
    await tx.create({ id: ROOT, workspaceId: WS, parentId: null, orderKey: 'a0' })
    await tx.create({
      id: TARGET, workspaceId: WS, parentId: ROOT, orderKey: 'a1', content: 'original',
    })
  }, { scope: ChangeScope.BlockDefault })
  await upload(a, server)
  for (const device of [a, b]) await deliverAndDrain(device, server)

  return { a, b, server }
}

/** Quiesce: drain uploads, deliver the resulting echoes, prove the fixpoint. */
const quiesce = async (devices: readonly Device[], server: FakeSyncServer) => {
  for (let round = 0; round < 3; round++) {
    for (const device of devices) await upload(device, server)
    for (const device of devices) await deliverAndDrain(device, server)
  }
}

/** Like `setup`, but the SERVER clock sits BELOW both devices and A runs an
 *  hour and a half ahead of it — past the trusted-skew cap. That makes the
 *  future-clamp live (the default `setup` deliberately keeps it quiet), which
 *  is the region the two tests at the bottom of this file are about. */
const setupFarAheadClock = async () => {
  await resetTestDb(dbA.db)
  await resetTestDb(dbB.db)
  let serverClock = 1_700_000_000_000
  const server = createFakeSyncServer({ now: () => ++serverClock })

  const mk = (db: TestDb['db'], tag: 'a' | 'b', clockStart: number): Device => {
    let time = clockStart
    let idCursor = 0
    const { repo, cache } = createTestRepo({
      db, user: { id: `user-${tag}` }, now: () => ++time,
      newId: () => `${tag}-gen-${++idCursor}`,
    })
    repo.setActiveWorkspaceId(WS)
    return { db, repo, cache, cursor: 0 }
  }
  const a = mk(dbA.db, 'a', 1_700_000_000_000 + 5_400_000)
  const b = mk(dbB.db, 'b', 1_700_000_000_000)

  await a.repo.tx(async tx => {
    await tx.create({ id: ROOT, workspaceId: WS, parentId: null, orderKey: 'a0' })
    await tx.create({
      id: TARGET, workspaceId: WS, parentId: ROOT, orderKey: 'a1', content: 'original',
    })
  }, { scope: ChangeScope.BlockDefault })
  await upload(a, server)
  for (const device of [a, b]) await deliverAndDrain(device, server)

  return { a, b, server }
}

/** The contended edit both far-ahead-clock tests share: B changes content and
 *  lands first; A, which has not seen B's edit, changes a different column.
 *  Resolves to the stamp A gave its own edit. */
const contendOnTarget = async (a: Device, b: Device, server: FakeSyncServer) => {
  await b.repo.tx(async tx => {
    await tx.update(TARGET, { content: 'B-content' })
  }, { scope: ChangeScope.BlockDefault })
  await upload(b, server)

  await a.repo.tx(async tx => {
    await tx.update(TARGET, { properties: { color: 'red' } })
  }, { scope: ChangeScope.BlockDefault })
  const written = a.cache.getSnapshot(TARGET)!.updatedAt
  await upload(a, server)

  await quiesce([a, b], server)
  return written
}

describe('concurrent edits on one row converge (issue #381)', () => {
  it('the second editor materializes the merged row instead of equal-stamp-skipping its own echo', async () => {
    const { a, b, server } = await setup()

    // B edits content and lands FIRST.
    await b.repo.tx(async tx => {
      await tx.update(TARGET, { content: 'B-content' })
    }, { scope: ChangeScope.BlockDefault })
    await upload(b, server)

    // A edits a DIFFERENT column, concurrently — it has not seen B's edit, so
    // its patch is built against the pre-B base. A's clock leads, so its
    // proposed stamp already exceeds the server's post-B stamp: this is exactly
    // the case where the old content bump handed the merged row back at A's own
    // stamp and A's echo was skipped.
    await a.repo.tx(async tx => {
      await tx.update(TARGET, { properties: { color: 'red' } })
    }, { scope: ChangeScope.BlockDefault })
    await upload(a, server)

    await quiesce([a, b], server)

    const merged = serverRow(server, TARGET)
    expect(merged, 'server merged both columns (per-column LWW)').toMatchObject({
      content: 'B-content',
      properties_json: JSON.stringify({ color: 'red' }),
    })
    // The point of the fix: A ends up holding B's content, not its own stale base.
    expect(await readRow(a, TARGET)).toMatchObject({
      content: 'B-content',
      properties_json: JSON.stringify({ color: 'red' }),
    })
    expect(await readRow(a, TARGET)).toEqual(await readRow(b, TARGET))
  })

  it('converges when both devices write the SAME value and the merge changes no content column', async () => {
    const { a, b, server } = await setup()

    // B renames the block and then deletes it — two txs, one upload, so the
    // compactor coalesces them into ONE wire PATCH carrying {content, deleted}.
    await b.repo.tx(async tx => {
      await tx.update(TARGET, { content: 'B-renamed' })
    }, { scope: ChangeScope.BlockDefault })
    await b.repo.tx(async tx => {
      await tx.delete(TARGET)
    }, { scope: ChangeScope.BlockDefault })
    await upload(b, server)

    // A concurrently deletes the same block. Its patch sets deleted=1 — a value
    // the merged server row ALREADY has, so the merge changes no content column
    // and the pre-fix content-gated bump never fired: the row came back at A's
    // own stamp and A silently kept the pre-rename content forever. Drift, not
    // content, is what makes this case visible.
    await a.repo.tx(async tx => {
      await tx.delete(TARGET)
    }, { scope: ChangeScope.BlockDefault })
    await upload(a, server)

    await quiesce([a, b], server)

    expect(serverRow(server, TARGET)).toMatchObject({ content: 'B-renamed', deleted: 1 })
    expect(await readRow(a, TARGET), "A learns B's rename that rode along with the delete")
      .toMatchObject({ content: 'B-renamed', deleted: 1 })
    expect(await readRow(a, TARGET)).toEqual(await readRow(b, TARGET))
  })

  it('converges when the contending author\'s clock runs past the trusted-skew cap', async () => {
    // Smoke coverage for a region nothing else in JS reaches: both this file's
    // `setup` and the two-repo fuzzer pin the server clock ~1e11 ms AHEAD of
    // both devices so the future-clamp never fires. Here the server clock sits
    // BELOW the devices, so the clamp is live and A's proposal lands past the
    // cap.
    //
    // Being precise about what this does and does not prove: it does NOT pin
    // the cap or the collision guard — mutating either away leaves it green.
    // The reason is worth recording, because it is the useful finding: once the
    // clamp is live it has ALREADY pushed the server's stamp off A's local one,
    // so the equal-stamp collision #381 needs cannot form via this path at all.
    // The cap boundary is pinned by the model-level test below (and pgTAP 9);
    // this one guards against the far-ahead-clock case diverging some other way.
    const { a, b, server } = await setupFarAheadClock()
    await contendOnTarget(a, b, server)

    expect(await readRow(a, TARGET), 'the far-ahead author still learns the merged content')
      .toMatchObject({ content: 'B-content' })
    expect(await readRow(a, TARGET)).toEqual(await readRow(b, TARGET))
  })

  it('the far-ahead author\'s cache follows disk to the merged row (#526)', async () => {
    const { a, b, server } = await setupFarAheadClock()
    const written = await contendOnTarget(a, b, server)

    const disk = await readRow(a, TARGET)
    expect(disk, 'disk converged').toMatchObject({ content: 'B-content' })
    expect(written, 'precondition: the merged row is stamped below what A wrote')
      .toBeGreaterThan(disk!.updated_at)
    expect(a.cache.getSnapshot(TARGET)).toMatchObject({
      content: 'B-content', properties: { color: 'red' }, updatedAt: disk!.updated_at,
    })
  })

  // The exact cap-boundary collision below can't be steered through the real
  // pipeline (the proposal has to land on one specific millisecond), so it is
  // pinned against the server model directly. The end-to-end case above covers
  // the clamp-live region broadly; this covers the single value where the
  // arithmetic goes wrong.
  it('never returns a drifted patch at the author\'s own proposed stamp, even at the cap boundary', async () => {
    const SERVER_NOW = 1_700_000_000_000
    const server = createFakeSyncServer({ now: () => SERVER_NOW })

    await server.createRows([{
      id: 'x', workspace_id: WS, parent_id: null, order_key: 'a0', content: 'theirs',
      properties_json: '{}', references_json: '[]',
      created_at: SERVER_NOW - 1000, updated_at: SERVER_NOW - 1000,
      user_updated_at: SERVER_NOW - 1000, created_by: 'user-b', updated_by: 'user-b',
      deleted: false,
    }])

    // One millisecond past the cap: least() returns the cap, and `+ 1` lands
    // back exactly on the proposal — the author's own local stamp, which is
    // what the echo skip keys on.
    const proposed = SERVER_NOW + MAX_TRUSTED_SKEW_MS + 1
    await server.applyPatches([{
      id: 'x',
      payload: {
        workspace_id: WS, content: 'mine', updated_at: proposed,
        user_updated_at: proposed, updated_by: 'user-a',
        base_updated_at: SERVER_NOW - 999_999, // stale ⇒ drifted
      },
    }])

    expect(
      server.rows().find(row => row.id === 'x')?.updated_at,
      'a drifted merge must never come back at the stamp the author already holds',
    ).not.toBe(proposed)
  })

  it('a pre-upgrade patch leading a burst still forces the echo, through the real compactor', async () => {
    // The compactor's keep-first-base rule has a unit test, but that one asserts
    // a payload SHAPE. The claim that actually matters is the one in its
    // comment: inheriting a later patch's base can make a burst read as clean
    // and hand the row back at the author's own stamp — the equal-stamp skip,
    // i.e. #381 again. Nothing pinned that, so reverting the rule broke only
    // the shape assertion. This drives the real `compactBlockCrudEntries` into
    // the real server model and asserts the STAMP outcome instead.
    //
    // `ps_crud` is persistent across a bundle upgrade, so the leading patch
    // carries no base (queued by the old build) while the trailing one does.
    const V = 1_700_000_001_000
    const server = createFakeSyncServer({ now: () => 1_800_000_000_000 })
    await server.createRows([{
      id: 'x', workspace_id: WS, parent_id: null, order_key: 'a0', content: 'original',
      properties_json: '{}', references_json: '[]',
      created_at: V, updated_at: V, user_updated_at: V,
      created_by: 'user-a', updated_by: 'user-a', deleted: false,
    }])

    // Device B's concurrent edit lands first and advances the server to V+1 —
    // which is exactly the local stamp A's second edit was made against.
    await server.applyPatches([{
      id: 'x',
      payload: {workspace_id: WS, content: 'B-content', updated_at: V + 1, base_updated_at: V},
    }])
    expect(server.rows().find(r => r.id === 'x')?.updated_at).toBe(V + 1)

    // Device A's burst: edit 1 pre-upgrade (no base), edit 2 post-upgrade
    // (base = A's own local stamp from edit 1, V+1).
    const [operation] = __compactBlockCrudEntriesForTest([
      crudEntry(1, UpdateType.PATCH, 'blocks', 'x',
        1, {workspace_id: WS, properties_json: '{"color":"red"}', updated_at: V + 1}),
      crudEntry(2, UpdateType.PATCH, 'blocks', 'x',
        2, {workspace_id: WS, properties_json: '{"color":"blue"}', updated_at: V + 2,
          base_updated_at: V + 1}),
    ])
    // Narrows the compacted-operation union, and fails loudly if the burst ever
    // stops coalescing to a single patch (which would make the rest vacuous).
    if (operation?.kind !== 'patch') {
      throw new Error(`expected one compacted patch op, got ${operation?.kind}`)
    }
    await server.applyPatches([{id: 'x', payload: operation.payload}])

    // A's local row sits at V+2. If the burst shipped the inherited base it read
    // as clean, the server took A's proposal verbatim, and A's echo would come
    // back at V+2 — its own stamp — and be skipped, leaving A on 'original'.
    expect(
      server.rows().find(r => r.id === 'x')?.updated_at,
      "the echo must not return at the author's own stamp",
    ).not.toBe(V + 2)
    expect(server.rows().find(r => r.id === 'x')?.content).toBe('B-content')
  })

  it('reads a digit-string base the same way a numeric one is read, as Postgres does', async () => {
    // Oracle fidelity, not product behaviour: the real RPC reads the base with
    // `patch->>'base_updated_at'`, which returns the same text for a JSON number
    // and a JSON string of digits — verified against a live Postgres, where the
    // two forms produce byte-identical rows. The shipped client only ever emits
    // a number (`json_set` over an INTEGER column), so this is unreachable in
    // production; it matters because this fake is the convergence fuzzer's model
    // of the server, and a model that treats a string base as "absent" would
    // BUMP where production does not — masking a real #381 case rather than
    // inventing a false one.
    const SERVER_NOW = 1_700_000_000_000
    const seededVersion = SERVER_NOW - 1000

    const build = async (base: unknown) => {
      const server = createFakeSyncServer({ now: () => SERVER_NOW })
      await server.createRows([{
        id: 'x', workspace_id: WS, parent_id: null, order_key: 'a0', content: 'v0',
        properties_json: '{}', references_json: '[]',
        created_at: seededVersion, updated_at: seededVersion,
        user_updated_at: seededVersion, created_by: 'u', updated_by: 'u', deleted: false,
      }])
      await server.applyPatches([{
        id: 'x',
        payload: {
          workspace_id: WS, content: 'v1', updated_at: SERVER_NOW,
          user_updated_at: SERVER_NOW, updated_by: 'u', base_updated_at: base,
        },
      }])
      return server.rows().find(row => row.id === 'x')?.updated_at
    }

    // A base equal to the row's version means no drift, so the proposal stands.
    expect(await build(String(seededVersion))).toBe(await build(seededVersion))
    expect(await build(seededVersion)).toBe(SERVER_NOW)
  })

  it('leaves an UNCONTENDED echo skippable, so the fix costs one re-materialize per contended write and no more', async () => {
    // The cost floor. Making every echo re-materialize would also fix #381 —
    // and would rewrite every edited row on its author's device, fleet-wide,
    // re-firing the FTS/alias/reference triggers each time. This asserts the
    // base protocol buys the fix WITHOUT that: an edit nobody contended still
    // comes back at the author's own stamp and is skipped.
    const { a, server } = await setup()

    await a.repo.tx(async tx => {
      await tx.update(TARGET, { content: 'solo-edit' })
    }, { scope: ChangeScope.BlockDefault })
    await upload(a, server)

    const outcome = await deliverAndDrain(a, server)
    expect(outcome?.skippedStale, 'the uncontended echo is recognized as the author\'s own write')
      .toContain(TARGET)
    expect(outcome?.applied, 'and is NOT re-materialized').not.toContain(TARGET)
  })
})

describe('two devices creating one deterministic id', () => {
  const SHARED = '11111111-1111-4111-8111-111111111111'
  const FIRST = '22222222-2222-4222-8222-222222222222'
  const ADDED = '33333333-3333-4333-8333-333333333333'

  /** What an importer does on every device that sees the same outside item. */
  const mint = async (device: Device) => {
    await device.repo.tx(async tx => {
      await tx.create({
        id: SHARED, workspaceId: WS, parentId: ROOT, orderKey: 'a2', content: `((${FIRST}))`,
      })
    }, { scope: ChangeScope.BlockDefault })
    await device.repo.awaitProcessors()
  }

  const referencedIds = (json: unknown): string[] =>
    (JSON.parse(json as string) as Array<{ id: string }>).map(ref => ref.id).sort()

  /** `first` creates the block and adds a link; `late` creates it too, before
   *  receiving that row. */
  const collide = async (first: Device, late: Device, server: FakeSyncServer) => {
    await mint(first)
    await edit(first, `((${FIRST})) ((${ADDED}))`)
    await upload(first, server)
    expect(referencedIds(serverRow(server, SHARED)?.references_json)).toEqual([FIRST, ADDED])

    await mint(late)
    expect(late.cache.getSnapshot(SHARED)?.references.map(ref => ref.id), 'derived from its own copy')
      .toEqual([FIRST])
  }

  const edit = async (device: Device, content: string) => {
    await device.repo.tx(async tx => {
      await tx.update(SHARED, { content })
    }, { scope: ChangeScope.BlockDefault })
    await device.repo.awaitProcessors()
  }

  const expectEverywhere = async (
    devices: readonly Device[], server: FakeSyncServer, content: string, ids: string[],
  ) => {
    const rows = [serverRow(server, SHARED), ...await Promise.all(devices.map(device =>
      device.db.get<Record<string, unknown>>(
        'SELECT content, references_json FROM blocks WHERE id = ?', [SHARED])))]
    for (const row of rows) {
      expect(row?.content).toBe(content)
      expect(referencedIds(row?.references_json)).toEqual(ids)
    }
    for (const device of devices) expect(device.cache.getSnapshot(SHARED)?.content).toBe(content)
  }

  // Device A's clock leads B's, so the pair covers a late create stamped both
  // below and above the row it collides with.
  it.each([['behind', 'a', 'b'], ['ahead', 'b', 'a']] as const)(
    'a late create with its clock %s leaves the existing row as it is, and shows it',
    async (_clock, first, late) => {
      const { server, ...devices } = await setup([referencesDataExtension])
      const both = [devices.a, devices.b]
      await collide(devices[first], devices[late], server)
      await quiesce(both, server)
      await expectEverywhere(both, server, `((${FIRST})) ((${ADDED}))`, [FIRST, ADDED])
    })

  it('an edit made on the late copy lands with the references of its content', async () => {
    const { a, b, server } = await setup([referencesDataExtension])
    await collide(a, b, server)
    // Same links, so the parse writes no references of its own.
    await edit(b, `((${FIRST})) note`)
    await quiesce([a, b], server)
    await expectEverywhere([a, b], server, `((${FIRST})) note`, [FIRST])
  })
})

/** The server's row can carry an older stamp than this device's own write. What
 *  decides whether it replaces that write is which came first, the delivery or
 *  the write — see `local_write_since` on `blocks_synced_changes`. */
describe('a server row stamped below this device\'s own write', () => {
  const DETERMINISTIC = 'same-id-everywhere'
  const createSame = (device: Device) => device.repo.tx(async tx => {
    await tx.create({
      id: DETERMINISTIC, workspaceId: WS, parentId: ROOT, orderKey: 'a2', content: 'imported',
    })
  }, { scope: ChangeScope.BlockDefault })
  const setContent = (device: Device, id: string, content: string) => device.repo.tx(async tx => {
    await tx.update(id, { content })
  }, { scope: ChangeScope.BlockDefault })
  const shown = (device: Device, id: string) => device.cache.getSnapshot(id)?.content

  it('replaces a create that lost to a row the server already held, on screen as well as on disk', async () => {
    // A's clock leads, so B is the device that imported and edited first.
    const { a, b, server } = await setup()
    await createSame(b)
    await setContent(b, DETERMINISTIC, 'edited on B')
    await upload(b, server)

    await createSame(a)
    const written = a.cache.getSnapshot(DETERMINISTIC)!.updatedAt
    await quiesce([a, b], server)

    expect((await readRow(a, DETERMINISTIC))!.updated_at).toBeLessThan(written)
    expect(await readRow(a, DETERMINISTIC)).toMatchObject({ content: 'edited on B' })
    expect(shown(a, DETERMINISTIC)).toBe('edited on B')

    // What the stale view cost: an edit made from it replaced B's text.
    await setContent(a, DETERMINISTIC, `${shown(a, DETERMINISTIC)}, then A`)
    await quiesce([a, b], server)
    expect(serverRow(server, DETERMINISTIC)).toMatchObject({ content: 'edited on B, then A' })
  })

  it('does not replace an edit made after the row was staged, though the edit is already acknowledged', async () => {
    const { a, b, server } = await setup()
    await setContent(b, TARGET, 'edited on B')
    await upload(b, server)
    await deliver(a, server)

    await setContent(a, TARGET, 'typed on A')
    await upload(a, server)
    const outcome = await drain(a)

    expect(outcome!.skippedStale).toEqual([TARGET])
    expect(await readRow(a, TARGET)).toMatchObject({ content: 'typed on A' })
    expect(shown(a, TARGET)).toBe('typed on A')

    await quiesce([a, b], server)
    for (const device of [a, b]) {
      expect(await readRow(device, TARGET)).toMatchObject({ content: 'typed on A' })
      expect(shown(device, TARGET)).toBe('typed on A')
    }
  })

  it('shows the server\'s row when the re-delivery repeats the version staged before the create', async () => {
    const { a, b, server } = await setup()
    await createSame(b)
    await setContent(b, DETERMINISTIC, 'edited on B')
    await upload(b, server)
    await deliver(a, server)

    await createSame(a)
    await upload(a, server)
    await drain(a)
    await quiesce([a, b], server)

    expect(await readRow(a, DETERMINISTIC)).toMatchObject({ content: 'edited on B' })
    expect(shown(a, DETERMINISTIC)).toBe('edited on B')
  })
})
