import { type CrudEntry, UpdateType, type CrudTransaction, type CommonPowerSyncDatabase } from '@powersync/common'
import { crudEntry } from '@/data/test/crudEntry'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'

const supabaseRef = vi.hoisted(() => ({
  rpc: vi.fn(),
  from: vi.fn(),
  /** The signal each request was bounded with, in order. */
  deadlines: [] as AbortSignal[],
  /** The Authorization header each request carried, in order. */
  authorizations: [] as string[],
  /** The account signed in to this browser; its token is `token-<userId>`. */
  signedIn: 'user-a' as string | null,
}))
const sessionOf = vi.hoisted(() => (userId: string | null) =>
  userId ? {user: {id: userId}, access_token: `token-${userId}`} : null)

/** A PostgREST request as the upload path uses one: awaitable, and able to
 *  take the account's token and the signal that bounds it. */
const request = vi.hoisted(() => <T>(result: T) =>
  Object.assign(Promise.resolve(result), {
    setHeader(name: string, value: string) {
      if (name === 'Authorization') supabaseRef.authorizations.push(value)
      return this
    },
    abortSignal(signal: AbortSignal) {
      supabaseRef.deadlines.push(signal)
      return this
    },
  }))

vi.hoisted(() => vi.stubEnv('VITE_POWERSYNC_URL', 'https://sync.invalid'))
vi.mock('@/services/supabase.js', () => ({
  supabase: {
    auth: {getSession: async () => ({data: {session: sessionOf(supabaseRef.signedIn)}, error: null})},
    rpc: (...args: unknown[]) => request(supabaseRef.rpc(...args)),
    from: (...args: unknown[]) => supabaseRef.from(...args),
  },
  hasSupabaseAuthConfig: true,
  readPersistedSession: () => sessionOf(supabaseRef.signedIn),
}))

import {
  AMBIGUOUS_RETRY_BUDGET,
  MAX_PATCHES_PER_SUPABASE_RPC,
  MAX_CREATES_PER_SUPABASE_RPC,
  __supabaseUploadSinkForTest,
  __applyCompactedBlockOperationsForTest,
  __recordRejectionToTableForTest,
  __compactBlockCrudEntriesForTest,
  __encryptUploadOpsForTest,
  __chunkBlockUpsertsForTest,
  __uploadTransactionsWithFallbackForTest,
  createPowerSyncConnector,
  uploadLockName,
  type BlockUploadSink,
  type CompactedBlockOperation,
  type GetWorkspaceMode,
  type UploadDeps,
} from './powersync'
import { classifyUploadError } from './uploadErrorClassifier'
import { isTabHeld } from '@/utils/tabHold'
import type { GetCek } from '@/sync/transform'
import { generateWorkspaceKeyBytes, importWorkspaceKey } from '@/sync/crypto/workspaceKey'
import { hasEnvelopePrefix } from '@/sync/crypto/envelope'

const supabaseSink = __supabaseUploadSinkForTest('user-a')

const put = (
  clientId: number,
  id: string,
  data: Record<string, unknown>,
  txId = 1,
) => crudEntry(clientId, UpdateType.PUT, 'blocks', id, txId, data)

const patch = (
  clientId: number,
  id: string,
  data: Record<string, unknown>,
  txId = 1,
) => crudEntry(clientId, UpdateType.PATCH, 'blocks', id, txId, data)

const del = (clientId: number, id: string, txId = 1) =>
  crudEntry(clientId, UpdateType.DELETE, 'blocks', id, txId)

describe('PowerSync upload compaction', () => {
  it('fuses same-tx PUT + PATCH into a single create with merged columns', () => {
    // Within one tx, the developer's intent is a single atomic state — the
    // PUT+PATCH split is an abstraction artefact (e.g. `tx.create` followed
    // by `addTypeInTx` writing the types property as a PATCH). Fusing lets
    // the wire op stay a single insert-or-skip CREATE, so a fresh client
    // bootstrapping over an already-synced server row never clobbers the
    // saved `properties_json`.
    const operations = __compactBlockCrudEntriesForTest([
      put(1, 'block-a', {
        workspace_id: 'workspace-a',
        parent_id: null,
        order_key: 'a0',
        content: 'A',
        properties_json: '{}',
        updated_at: 1,
      }, /* txId */ 1),
      patch(2, 'block-a', {
        properties_json: '{"alias":["A"]}',
        updated_at: 2,
      }, /* txId */ 1),
      patch(3, 'block-a', {
        properties_json: '{"alias":["A"],"types":["page"]}',
        updated_at: 3,
      }, /* txId */ 1),
    ])

    expect(operations).toEqual([
      {
        kind: 'create',
        id: 'block-a',
        order: 0,
        payload: {
          id: 'block-a',
          workspace_id: 'workspace-a',
          parent_id: null,
          order_key: 'a0',
          content: 'A',
          properties_json: '{"alias":["A"],"types":["page"]}',
          updated_at: 3,
        },
      },
    ])
  })

  it('keeps PUT and PATCH separate when they come from different transactions', () => {
    // Cross-tx: the PUT is the bootstrap insert; the PATCH is a later
    // user-intentional edit (separate tx). The PATCH must still land on the
    // server even when the CREATE is a no-op insert-or-skip on a row the
    // server already has — that's how user edits committed before initial
    // sync still propagate after the deterministic-id collision is detected.
    const operations = __compactBlockCrudEntriesForTest([
      put(1, 'block-a', {
        workspace_id: 'workspace-a',
        parent_id: null,
        order_key: 'a0',
        content: 'A',
        properties_json: '{}',
        updated_at: 1,
      }, /* txId */ 1),
      patch(2, 'block-a', {
        properties_json: '{"alias":["A"]}',
        updated_at: 2,
      }, /* txId */ 2),
      patch(3, 'block-a', {
        properties_json: '{"alias":["A"],"types":["page"]}',
        updated_at: 3,
      }, /* txId */ 3),
    ])

    expect(operations).toEqual([
      {
        kind: 'create',
        id: 'block-a',
        order: 0,
        payload: {
          id: 'block-a',
          workspace_id: 'workspace-a',
          parent_id: null,
          order_key: 'a0',
          content: 'A',
          properties_json: '{}',
          updated_at: 1,
        },
      },
      {
        kind: 'patch',
        id: 'block-a',
        order: 0,
        payload: {
          properties_json: '{"alias":["A"],"types":["page"]}',
          updated_at: 3,
        },
      },
    ])
  })

  describe('references written after the create, in a later transaction', () => {
    const REFS = '[{"id":"x","alias":"X"}]'
    const payloads = (...later: Record<string, unknown>[]) =>
      __compactBlockCrudEntriesForTest([
        put(1, 'block-a', {content: '[[X]]', references_json: '[]', updated_at: 1}, 1),
        ...later.map((data, i) => patch(i + 2, 'block-a', data, i + 2)),
      ]).map(op => [op.kind, 'payload' in op ? op.payload : null])

    it('go into the create, and the patch keeps its stamps', () => {
      expect(payloads({references_json: REFS, updated_at: 2, base_updated_at: 1})).toEqual([
        ['create', {id: 'block-a', content: '[[X]]', references_json: REFS, updated_at: 1}],
        ['patch', {updated_at: 2, base_updated_at: 1}],
      ])
    })

    it('go into the create when the patch also moves the block', () => {
      expect(payloads(
        {order_key: 'a1', updated_at: 2, base_updated_at: 1},
        {references_json: REFS, updated_at: 3, base_updated_at: 2},
      )).toEqual([
        ['create', {id: 'block-a', content: '[[X]]', references_json: REFS, updated_at: 1}],
        ['patch', {order_key: 'a1', updated_at: 3, base_updated_at: 1}],
      ])
    })

    it('keep the create\'s own when the patch has none', () => {
      expect(payloads({order_key: 'a1', updated_at: 2})).toEqual([
        ['create', {id: 'block-a', content: '[[X]]', references_json: '[]', updated_at: 1}],
        ['patch', {order_key: 'a1', updated_at: 2}],
      ])
    })

    it.each([
      ['content', {content: 'edited [[X]]'}],
      ['properties', {properties_json: '{"a":1}'}],
    ])('ship with an edit to %s', (_name, edit) => {
      expect(payloads({references_json: REFS, updated_at: 2}, {...edit, updated_at: 3})).toEqual([
        ['create', {id: 'block-a', content: '[[X]]', references_json: '[]', updated_at: 1}],
        ['patch', {...edit, references_json: REFS, updated_at: 3}],
      ])
    })
  })

  it('emits a pure PUT as a single create op (insert-or-skip semantics on the server)', () => {
    const operations = __compactBlockCrudEntriesForTest([
      put(1, 'block-a', {
        workspace_id: 'workspace-a',
        parent_id: null,
        order_key: 'a0',
        content: 'A',
        properties_json: '{}',
        updated_at: 1,
      }),
    ])

    expect(operations).toEqual([
      {
        kind: 'create',
        id: 'block-a',
        order: 0,
        payload: {
          id: 'block-a',
          workspace_id: 'workspace-a',
          parent_id: null,
          order_key: 'a0',
          content: 'A',
          properties_json: '{}',
          updated_at: 1,
        },
      },
    ])
  })

  it('leaves update-only edits as patch uploads for normal single-edit latency', () => {
    const operations = __compactBlockCrudEntriesForTest([
      patch(1, 'block-a', {content: 'edited', updated_at: 2}),
      patch(2, 'block-a', {references_json: '[]', updated_at: 3}),
    ])

    expect(operations).toEqual([
      {
        kind: 'patch',
        id: 'block-a',
        order: 0,
        payload: {
          content: 'edited',
          references_json: '[]',
          updated_at: 3,
        },
      },
    ])
  })

  it('keeps the EARLIEST base_updated_at when coalescing a burst of patches (#381)', () => {
    // Every other column is last-write-wins — the newest value is what ships.
    // The base is the opposite: it describes the server state the burst started
    // from, and only the first patch knows that. Each later patch was stamped
    // against the previous LOCAL version, which the server has never seen, so
    // taking the last one could make a genuinely drifted burst look clean and
    // silently reintroduce the equal-stamp skip this key exists to prevent.
    const operations = __compactBlockCrudEntriesForTest([
      patch(1, 'block-a', {content: 'v1', updated_at: 101, base_updated_at: 100}, 1),
      patch(2, 'block-a', {content: 'v2', updated_at: 102, base_updated_at: 101}, 2),
      patch(3, 'block-a', {content: 'v3', updated_at: 103, base_updated_at: 102}, 3),
    ])

    expect(operations).toEqual([
      {
        kind: 'patch',
        id: 'block-a',
        order: 0,
        payload: {content: 'v3', updated_at: 103, base_updated_at: 100},
      },
    ])
  })

  it('keeps the earliest base UNKNOWN when a pre-upgrade patch leads the burst (#381)', () => {
    // `ps_crud` is persistent, so an upgrade can leave a PATCH queued by the
    // previous bundle (no base — it predates the trigger change) ahead of one
    // queued after the reload (base present). An absent base is not "no
    // opinion": the protocol reads unknown as drifted. Inheriting the later
    // patch's base would assert a starting point this burst never had, and if
    // that stamp happened to match the server's current version the merged
    // patch would read as CLEAN — the equal-stamp skip, right back again.
    const operations = __compactBlockCrudEntriesForTest([
      patch(1, 'block-a', {content: 'v1', updated_at: 101}, 1),
      patch(2, 'block-a', {content: 'v2', updated_at: 102, base_updated_at: 101}, 2),
    ])

    expect(operations).toEqual([
      {
        kind: 'patch',
        id: 'block-a',
        order: 0,
        payload: {content: 'v2', updated_at: 102},
      },
    ])
  })

  it('drops base_updated_at when a same-tx PATCH fuses into its CREATE', () => {
    // Creates go to apply_block_creates, which has no drift concept: an INSERT
    // has no prior version and the ON CONFLICT branch is a deliberate no-op
    // TOUCH that must not advance the stamp (#244). The key would be ignored by
    // that RPC's closed column list anyway — stripping keeps the create payload
    // to real columns.
    const operations = __compactBlockCrudEntriesForTest([
      put(1, 'block-a', {workspace_id: 'ws', content: 'A', updated_at: 1}, 1),
      patch(2, 'block-a', {content: 'A2', updated_at: 2, base_updated_at: 1}, 1),
    ])

    expect(operations).toEqual([
      {
        kind: 'create',
        id: 'block-a',
        order: 0,
        payload: {id: 'block-a', workspace_id: 'ws', content: 'A2', updated_at: 2},
      },
    ])
  })

  it('lets a final delete supersede earlier writes for the same block', () => {
    const operations = __compactBlockCrudEntriesForTest([
      put(1, 'block-a', {content: 'A'}),
      patch(2, 'block-a', {content: 'B'}),
      del(3, 'block-a'),
    ])

    expect(operations).toEqual([
      {
        kind: 'delete',
        id: 'block-a',
        order: 2,
      },
    ])
  })

  it('orders parent upserts before child upserts within a bulk request', () => {
    const chunks = __chunkBlockUpsertsForTest([
      {id: 'child', parent_id: 'parent', content: 'child'},
      {id: 'parent', parent_id: null, content: 'parent'},
      {id: 'sibling', parent_id: 'parent', content: 'sibling'},
    ], 500)

    expect(chunks.map(chunk => chunk.map(row => row.id))).toEqual([['parent', 'child', 'sibling']])
  })

  it('places a row listed before the parent cycle it hangs from after that cycle', () => {
    const chunks = __chunkBlockUpsertsForTest([
      {id: 'below', parent_id: 'a', content: 'below'},
      {id: 'a', parent_id: 'b', content: 'a'},
      {id: 'b', parent_id: 'a', content: 'b'},
      {id: 'self-child', parent_id: 'self', content: 'self-child'},
      {id: 'self', parent_id: 'self', content: 'self'},
    ], 500)

    const ids = chunks.flat().map(row => row.id)
    expect(ids.indexOf('a')).toBeLessThan(ids.indexOf('below'))
    expect(ids.indexOf('self')).toBeLessThan(ids.indexOf('self-child'))
  })
})

// ===========================================================================
// uploadTransactionsWithFallback — rejection-tolerance orchestrator.
//
// The handler runs an optimistic batched upload (current fast path); on
// ANY failure (transient, permanent, or ambiguous) it isolates per tx by
// re-applying each tx individually — draining the succeeded prefix,
// recording a permanent rejection to ps_crud_rejected, and re-throwing a
// transient one so only the failing tx retries. The original alternative —
// `throw` the whole batch on any failure — jammed the bucket on a permanent
// error, and (once creates became insert-or-TOUCH) re-touched every
// already-landed create on every retry of a transient error.
// ===========================================================================

interface FakeTransaction {
  readonly transactionId: number
  readonly crud: CrudEntry[]
  completed: boolean
  complete: () => Promise<void>
}

const fakeTx = (transactionId: number, entries: CrudEntry[]): FakeTransaction => {
  const tx: FakeTransaction = {
    transactionId,
    crud: entries,
    completed: false,
    complete: async () => {
      tx.completed = true
    },
  }
  return tx
}

const fakeDb = {} as CommonPowerSyncDatabase

const fkError = (): Error => {
  const err = new Error('insert or update on table "blocks" violates foreign key constraint')
  ;(err as Error & {code: string}).code = '23503'
  return err
}

const networkError = (): Error => new Error('fetch failed')

const collectCalls = () => {
  const applyOperations = vi.fn<UploadDeps['applyOperations']>().mockResolvedValue(undefined)
  const recordRejection = vi.fn<UploadDeps['recordRejection']>().mockResolvedValue(undefined)
  return {applyOperations, recordRejection}
}

describe('encryptUploadOps (encrypt-on-upload)', () => {
  const create = (id: string, payload: Record<string, unknown>): CompactedBlockOperation =>
    ({kind: 'create', id, payload: {id, ...payload}, order: 0})
  const patchOp = (id: string, payload: Record<string, unknown>): CompactedBlockOperation =>
    ({kind: 'patch', id, payload, order: 0})

  it('is identity for plaintext workspaces and passes deletes through', async () => {
    const getCek: GetCek = async () => null
    const ops: CompactedBlockOperation[] = [
      create('a', {workspace_id: 'w', content: 'hi'}),
      {kind: 'delete', id: 'b', order: 1},
    ]
    const out = await __encryptUploadOpsForTest(ops, () => 'none', getCek)
    expect(out).toEqual(ops)
  })

  it('seals content columns for e2ee creates and patches, leaving id + workspace_id clear', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const getCek: GetCek = async () => key
    const getMode: GetWorkspaceMode = () => 'e2ee'

    const out = await __encryptUploadOpsForTest(
      [
        create('a', {workspace_id: 'w', content: 'plain', properties_json: '{}', references_json: '[]'}),
        patchOp('b', {workspace_id: 'w', content: 'edit'}),
      ],
      getMode, getCek,
    )

    const c = out[0] as Extract<CompactedBlockOperation, {kind: 'create'}>
    expect(c.payload.id).toBe('a')
    expect(c.payload.workspace_id).toBe('w')
    expect(hasEnvelopePrefix(c.payload.content as string)).toBe(true)
    expect(hasEnvelopePrefix(c.payload.properties_json as string)).toBe(true)

    const p = out[1] as Extract<CompactedBlockOperation, {kind: 'patch'}>
    expect(hasEnvelopePrefix(p.payload.content as string)).toBe(true)
  })

  describe('key reads', () => {
    const manyOps = (): CompactedBlockOperation[] => [
      ...Array.from({length: 5}, (_, i) => create(`a${i}`, {workspace_id: 'w1', content: 'x'})),
      ...Array.from({length: 5}, (_, i) => patchOp(`b${i}`, {workspace_id: 'w2', content: 'y'})),
    ]

    it('reads the key once per workspace per call, not once per op', async () => {
      const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
      const getCek = vi.fn<GetCek>(async () => key)
      await __encryptUploadOpsForTest(manyOps(), () => 'e2ee', getCek)
      expect(getCek.mock.calls.map(([ws]) => ws).sort()).toEqual(['w1', 'w2'])
    })

    it('still rejects the batch when the key lookup rejects', async () => {
      const getCek = vi.fn<GetCek>(async () => { throw new Error('idb unavailable') })
      await expect(__encryptUploadOpsForTest(manyOps(), () => 'e2ee', getCek))
        .rejects.toThrow('idb unavailable')
      expect(getCek.mock.calls.length).toBeLessThanOrEqual(2)
    })

    it('still rejects the batch when the key is missing', async () => {
      await expect(__encryptUploadOpsForTest(manyOps(), () => 'e2ee', async () => null))
        .rejects.toThrow(/no workspace key/)
    })

    it('reads the key again on the next call', async () => {
      const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
      const getCek = vi.fn<GetCek>(async () => key)
      await __encryptUploadOpsForTest(manyOps(), () => 'e2ee', getCek)
      await __encryptUploadOpsForTest(manyOps(), () => 'e2ee', getCek)
      expect(getCek).toHaveBeenCalledTimes(4)
    })
  })

  describe.each([['create', create], ['patch', patchOp]] as const)('%s upload', (_, operation) => {
    it.each([['missing', undefined], ['empty', '']] as const)(
      'refuses a %s workspace_id before resolving its mode',
      async (_, workspaceId) => {
        const getMode = vi.fn<GetWorkspaceMode>(() => 'none')
        await expect(__encryptUploadOpsForTest(
          [operation('a', {content: 'x', workspace_id: workspaceId})], getMode, async () => null,
        )).rejects.toThrow(/workspace_id/)
        expect(getMode).not.toHaveBeenCalled()
      },
    )
  })
})

describe('uploadTransactionsWithFallback', () => {
  it('sends the prepared batch to applyOperations', async () => {
    const {applyOperations, recordRejection} = collectCalls()
    // prepareOperations returns its own transformed ops; assert those exact ops are
    // what applyOperations receives (i.e. encryption sits in the pipeline).
    const sealed: CompactedBlockOperation[] = [
      {kind: 'create', id: 'b1', order: 0, payload: {id: 'b1', workspace_id: 'w', content: 'SEALED'}},
    ]
    const prepareOperations = vi.fn(async () => sealed)
    const tx = fakeTx(1, [crudEntry(1, UpdateType.PUT, 'blocks', 'b1', 1, {workspace_id: 'w', content: 'plain'})])

    await __uploadTransactionsWithFallbackForTest(
      fakeDb,
      [tx] as unknown as CrudTransaction[],
      {applyOperations, recordRejection, prepareOperations},
    )

    expect(prepareOperations).toHaveBeenCalledTimes(1)
    expect(applyOperations.mock.calls[0]![1]).toBe(sealed)
  })

  it('happy path: applies one batched call and completes the last tx (drains the whole batch)', async () => {
    // The fast path is unchanged from the original handler — one
    // compaction across all txs, one Supabase round trip, mark the
    // tail tx complete (which drains every preceding tx from
    // ps_crud). Mock applyOperations resolves cleanly; the fallback
    // loop must not run.
    const tx1 = fakeTx(1, [
      crudEntry(1, UpdateType.PUT, 'blocks', 'block-a', 1, {content: 'A'}),
    ])
    const tx2 = fakeTx(2, [
      crudEntry(2, UpdateType.PATCH, 'blocks', 'block-a', 2, {content: 'B'}),
    ])
    const {applyOperations, recordRejection} = collectCalls()

    await __uploadTransactionsWithFallbackForTest(
      fakeDb,
      [tx1, tx2] as unknown as CrudTransaction[],
      {applyOperations, recordRejection},
    )

    expect(applyOperations).toHaveBeenCalledTimes(1)
    expect(recordRejection).not.toHaveBeenCalled()
    expect(tx1.completed).toBe(false)         // batch.complete on the last tx drains both
    expect(tx2.completed).toBe(true)
  })

  it('permanent failure on batch: isolates per-tx, records the bad tx, drains the rest', async () => {
    // The original FK-jam scenario in miniature. The batch fails with
    // 23503; classifier marks permanent; per-tx fallback applies
    // tx1 (succeeds), tx2 (fails — recorded), tx3 (succeeds). All
    // three end up complete()'d so ps_crud drains; only tx2 lands
    // in ps_crud_rejected. Fixing commit: 58140b90d (issue #459).
    const tx1 = fakeTx(10, [crudEntry(1, UpdateType.PUT, 'blocks', 'block-a', 10, {content: 'A'})])
    const tx2 = fakeTx(20, [crudEntry(2, UpdateType.PATCH, 'blocks', 'block-b', 20, {deleted: true})])
    const tx3 = fakeTx(30, [crudEntry(3, UpdateType.PUT, 'blocks', 'block-c', 30, {content: 'C'})])
    const {applyOperations, recordRejection} = collectCalls()
    // Batch call (call 1) fails. Per-tx calls: tx1 ok, tx2 fails, tx3 ok.
    applyOperations
      .mockRejectedValueOnce(fkError())
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(fkError())
      .mockResolvedValueOnce(undefined)

    await __uploadTransactionsWithFallbackForTest(
      fakeDb,
      [tx1, tx2, tx3] as unknown as CrudTransaction[],
      {applyOperations, recordRejection},
    )

    expect(applyOperations).toHaveBeenCalledTimes(4)
    expect(recordRejection).toHaveBeenCalledTimes(1)
    expect(recordRejection.mock.calls[0]?.[1]).toBe(tx2)
    expect(tx1.completed).toBe(true)
    expect(tx2.completed).toBe(true)          // completed even though rejected — drains from ps_crud
    expect(tx3.completed).toBe(true)
  })

  it('transient failure on batch: drops to per-tx, drains the succeeded prefix, re-throws the rest', async () => {
    // A transient batch error does NOT re-throw the whole batch. It drops into
    // the per-tx loop so a succeeded prefix drains and only the still-failing tx
    // retries. This bounds the re-touch of the drained prefix (tx1 here): without
    // it, a transient failure on a later op (here tx2) would replay the whole
    // batch every ~5s, re-running apply_block_creates and re-touching every
    // already-landed create (tx1) — a real WAL write + fleet echo each — for the
    // life of the transient. tx1 drains once; tx2 stays queued (not recorded —
    // transient is not a rejection). Fixing commit: 05fe86074 (issue #459).
    const tx1 = fakeTx(1, [crudEntry(1, UpdateType.PUT, 'blocks', 'block-a', 1, {content: 'A'})])
    const tx2 = fakeTx(2, [crudEntry(2, UpdateType.PATCH, 'blocks', 'block-b', 2, {content: 'B'})])
    const {applyOperations, recordRejection} = collectCalls()
    applyOperations
      .mockRejectedValueOnce(networkError()) // batch fails transiently → per-tx
      .mockResolvedValueOnce(undefined)      // tx1 (already-landed create) drains
      .mockRejectedValueOnce(networkError()) // tx2 still transient → re-throw

    await expect(
      __uploadTransactionsWithFallbackForTest(
        fakeDb,
        [tx1, tx2] as unknown as CrudTransaction[],
        {applyOperations, recordRejection},
      ),
    ).rejects.toThrow('fetch failed')

    expect(applyOperations).toHaveBeenCalledTimes(3) // batch + tx1 + tx2 (was 1 whole-batch throw)
    expect(recordRejection).not.toHaveBeenCalled()
    expect(tx1.completed).toBe(true)  // succeeded prefix drains — no re-touch on retry
    expect(tx2.completed).toBe(false) // still-failing tx stays queued for retry
  })

  it('transient failure during per-tx fallback: re-throws so PowerSync retries the remainder', async () => {
    // Batch fails permanently → per-tx. tx1 applies fine, tx2 hits a
    // transient error. Throwing here is correct: tx1 stays drained
    // (its complete()'d), but tx2 + tx3 stay in ps_crud. PowerSync
    // calls uploadData again, we re-pull tx2 + tx3, retry. The
    // alternative (recording transient as a rejection) would silently
    // discard data on a temporary blip.
    const tx1 = fakeTx(1, [crudEntry(1, UpdateType.PUT, 'blocks', 'block-a', 1, {content: 'A'})])
    const tx2 = fakeTx(2, [crudEntry(2, UpdateType.PATCH, 'blocks', 'block-b', 2, {content: 'B'})])
    const tx3 = fakeTx(3, [crudEntry(3, UpdateType.PUT, 'blocks', 'block-c', 3, {content: 'C'})])
    const {applyOperations, recordRejection} = collectCalls()
    applyOperations
      .mockRejectedValueOnce(fkError())      // batch fails permanently → fallback
      .mockResolvedValueOnce(undefined)      // tx1 ok
      .mockRejectedValueOnce(networkError()) // tx2 transient

    await expect(
      __uploadTransactionsWithFallbackForTest(
        fakeDb,
        [tx1, tx2, tx3] as unknown as CrudTransaction[],
        {applyOperations, recordRejection},
      ),
    ).rejects.toThrow('fetch failed')

    expect(tx1.completed).toBe(true)
    expect(tx2.completed).toBe(false)
    expect(tx3.completed).toBe(false)
    expect(recordRejection).not.toHaveBeenCalled()
  })

  it('un-encryptable tx (missing e2ee key) does not jam the batch: drains the OK prefix, stops at it', async () => {
    // tx1 is plaintext (encryptable); tx2 is an e2ee workspace whose key is
    // momentarily unavailable, so prepareOperations throws for any batch containing it.
    // The guard must NOT abort the whole batch preflight: tx1 (the OK prefix)
    // drains, and we stop at tx2 (throw → PowerSync retries it once the key is
    // back). tx2 is NOT recorded as a rejection — a missing key is transient, so
    // discarding the edit would be data loss.
    const tx1 = fakeTx(1, [
      crudEntry(1, UpdateType.PUT, 'blocks', 'b1', 1, {workspace_id: 'w-ok', content: 'A'}),
    ])
    const tx2 = fakeTx(2, [
      crudEntry(2, UpdateType.PUT, 'blocks', 'b2', 2, {workspace_id: 'w-locked', content: 'B'}),
    ])
    const {applyOperations, recordRejection} = collectCalls()
    const prepareOperations = vi.fn(async (entries: readonly CrudEntry[]) => {
      const ops = __compactBlockCrudEntriesForTest(entries)
      if (
        ops.some(
          o => o.kind !== 'delete' && (o.payload as {workspace_id?: string}).workspace_id === 'w-locked',
        )
      ) {
        throw new Error('sync transform: no workspace key available for w-locked')
      }
      return ops as CompactedBlockOperation[]
    })

    await expect(
      __uploadTransactionsWithFallbackForTest(
        fakeDb,
        [tx1, tx2] as unknown as CrudTransaction[],
        {applyOperations, recordRejection, prepareOperations},
      ),
    ).rejects.toThrow(/workspace key/)

    expect(tx1.completed).toBe(true) // plaintext prefix drained
    expect(tx2.completed).toBe(false) // un-encryptable tx left queued for retry
    expect(recordRejection).not.toHaveBeenCalled()
  })

  it('per-tx fallback applies within-tx compaction (PUT + same-tx PATCH still fuse)', async () => {
    // Correctness check: when we drop from batched into per-tx, the
    // create+patch fusion that the original handler relies on for
    // bootstrap idempotence (see compactBlockCrudEntries comments)
    // must still apply within each tx. Otherwise a deterministic-id
    // bootstrap (user_prefs etc.) where the server already has the
    // row would receive a bare PATCH that wipes properties_json.
    const tx1 = fakeTx(1, [
      crudEntry(1, UpdateType.PUT, 'blocks', 'block-a', 1, {
        workspace_id: 'w', parent_id: null, content: 'A', properties_json: '{}',
      }),
      crudEntry(2, UpdateType.PATCH, 'blocks', 'block-a', 1, {
        properties_json: '{"types":["page"]}',
      }),
    ])
    const tx2 = fakeTx(2, [crudEntry(3, UpdateType.PUT, 'blocks', 'block-b', 2, {content: 'B'})])
    const {applyOperations, recordRejection} = collectCalls()
    applyOperations
      .mockRejectedValueOnce(fkError())      // force per-tx path
      .mockResolvedValueOnce(undefined)      // tx1 single fused create
      .mockResolvedValueOnce(undefined)      // tx2 single create

    await __uploadTransactionsWithFallbackForTest(
      fakeDb,
      [tx1, tx2] as unknown as CrudTransaction[],
      {applyOperations, recordRejection},
    )

    const tx1Ops = applyOperations.mock.calls[1]?.[1] as CompactedBlockOperation[]
    expect(tx1Ops).toHaveLength(1)
    expect(tx1Ops[0]).toMatchObject({
      kind: 'create',
      id: 'block-a',
      payload: expect.objectContaining({
        properties_json: '{"types":["page"]}', // PATCH folded into the PUT
      }),
    })
  })
})

// ===========================================================================
// applyCompactedBlockOperations — patch routing.
//
// The upload-routing trigger (clientSchema.ts) already strips unchanged
// columns from each PATCH envelope via the __noop sentinel pattern. The
// uploader must preserve that narrowing: shipping a full-row upsert
// would cross-clobber columns another client had just changed (a
// content-only edit overwriting a peer's properties_json, and vice
// versa). These tests pin the "PATCH opData reaches Supabase verbatim"
// contract — the heart of the cross-column-clobber fix.
// ===========================================================================

const stubSink = (overrides: Partial<BlockUploadSink> = {}): BlockUploadSink => ({
  createRows: vi.fn().mockResolvedValue(undefined),
  applyPatches: vi.fn().mockResolvedValue(undefined),
  deleteRow: vi.fn().mockResolvedValue(undefined),
  ...overrides,
})

const fakeDatabase = {} as CommonPowerSyncDatabase

describe('applyCompactedBlockOperations — patch routing', () => {
  it('ships every compacted PATCH as a single applyPatches call with verbatim payloads', async () => {
    // The cross-column-clobber regression test. The trigger
    // (clientSchema.ts CREATE_BLOCKS_UPLOAD_UPDATE_TRIGGER_SQL) emits
    // only the columns that changed in the tx; the RPC server-side
    // re-applies that narrowing via COALESCE on absent keys. The
    // uploader's job is to ship exactly those columns to the RPC.
    //
    // Two scenarios from the original fix brief carried over to the
    // batched RPC contract:
    //   • content-only edit: payload has content/updated_at/updated_by;
    //     properties_json absent → server-side properties_json
    //     unaffected.
    //   • property-only edit: payload has properties_json/updated_at/
    //     updated_by; content absent → server-side content unaffected.
    //
    // Batching matters: both patches collapse into one HTTP round trip,
    // not two. Pre-batching this was the throughput regression.
    const sink = stubSink()

    await __applyCompactedBlockOperationsForTest(
      fakeDatabase,
      [
        {
          kind: 'patch',
          id: 'block-a',
          payload: {content: 'new', updated_at: 7, updated_by: 'u1'},
          order: 0,
        },
        {
          kind: 'patch',
          id: 'block-b',
          payload: {properties_json: '{"foo":1}', updated_at: 8, updated_by: 'u1'},
          order: 1,
        },
      ],
      sink,
    )

    expect(sink.applyPatches).toHaveBeenCalledTimes(1)
    expect(sink.applyPatches).toHaveBeenCalledWith([
      {id: 'block-a', payload: {content: 'new', updated_at: 7, updated_by: 'u1'}},
      {id: 'block-b', payload: {properties_json: '{"foo":1}', updated_at: 8, updated_by: 'u1'}},
    ])
  })

  it('ships a single-patch batch as one applyPatches call', async () => {
    // Even when only one patch is compacted, the wire shape is still a
    // batch RPC call — confirms we don't have a "fast path" that
    // bypasses the RPC for single patches.
    const sink = stubSink()

    await __applyCompactedBlockOperationsForTest(
      fakeDatabase,
      [{kind: 'patch', id: 'block-a', payload: {content: 'edited'}, order: 0}],
      sink,
    )

    expect(sink.applyPatches).toHaveBeenCalledTimes(1)
    expect(sink.applyPatches).toHaveBeenCalledWith([
      {id: 'block-a', payload: {content: 'edited'}},
    ])
  })

  it('skips applyPatches entirely when the batch has no patch ops', async () => {
    // Creates-and-deletes-only batch must not hit the RPC at all —
    // an empty patches array is a wasted round trip.
    const sink = stubSink()

    await __applyCompactedBlockOperationsForTest(
      fakeDatabase,
      [{kind: 'create', id: 'block-a', payload: {id: 'block-a', content: 'A'}, order: 0}],
      sink,
    )

    expect(sink.applyPatches).not.toHaveBeenCalled()
  })

  it('propagates an applyPatches error so the orchestrator can quarantine', async () => {
    // The orchestrator's per-tx fallback only fires on thrown errors;
    // the patch path must not swallow them. Covers both the Supabase
    // error path and the missing-id path — the sink throws a
    // PGRST116-coded error there too.
    const fk = Object.assign(new Error('fk'), {code: '23503'})
    const sink = stubSink({applyPatches: vi.fn().mockRejectedValue(fk)})

    await expect(
      __applyCompactedBlockOperationsForTest(
        fakeDatabase,
        [{kind: 'patch', id: 'block-a', payload: {content: 'B'}, order: 0}],
        sink,
      ),
    ).rejects.toMatchObject({code: '23503'})
  })
})

// ===========================================================================
// defaultBlockUploadSink.applyPatches — Supabase RPC contract.
//
// The default sink wraps the per-row UPDATEs in a single
// `apply_block_patches` RPC call, so a 1-tx batch of N patches ships as
// one HTTP round trip instead of N. These tests pin the wire shape and
// the missing-id → PGRST116 mapping the orchestrator's permanent-error
// classifier relies on.
// ===========================================================================

describe('defaultBlockUploadSink.applyPatches — RPC contract', () => {
  beforeEach(() => {
    supabaseRef.rpc.mockReset()
  })

  it('flattens id + payload into one rpc("apply_block_patches", …) call', async () => {
    // Wire shape pin: each {id, payload} pair becomes one
    // {id, ...payload} entry in the patches array. The server-side
    // function destructures `id` for the WHERE clause and treats every
    // other key as a column to write.
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: null})

    await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'new', updated_at: 7, updated_by: 'u1'}},
    ])

    expect(supabaseRef.rpc).toHaveBeenCalledTimes(1)
    expect(supabaseRef.rpc).toHaveBeenCalledWith('apply_block_patches', {
      patches: [{id: 'block-a', content: 'new', updated_at: 7, updated_by: 'u1'}],
    })
  })

  it('packs a multi-patch batch into a single RPC call with N items', async () => {
    // The whole point of the RPC: N patches → one HTTP. Pre-batching,
    // this was N PostgREST round trips.
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: null})

    await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'A2'}},
      {id: 'block-b', payload: {properties_json: '{"foo":1}'}},
      {id: 'block-c', payload: {deleted: true}},
    ])

    expect(supabaseRef.rpc).toHaveBeenCalledTimes(1)
    expect(supabaseRef.rpc).toHaveBeenCalledWith('apply_block_patches', {
      patches: [
        {id: 'block-a', content: 'A2'},
        {id: 'block-b', properties_json: '{"foo":1}'},
        {id: 'block-c', deleted: true},
      ],
    })
  })

  it('chunks an oversized patch batch into multiple capped RPC calls', async () => {
    // A single compacted tx can carry tens of thousands of patches — a
    // schema-swap reprojection rewrites every block's references_json in one
    // repo.tx, and a bulk import lands as one big tx too. Shipping them all in
    // one apply_block_patches RPC runs N server-side UPDATEs (each firing the
    // per-write triggers) inside one statement, which blows past Postgres
    // statement_timeout (SQLSTATE 57014). A timeout classifies transient, so
    // PowerSync retries the same oversized batch forever and the queue never
    // drains. Cap the per-RPC size so each call stays well under the timeout;
    // the patches are column-narrow and idempotent, so splitting them across
    // separate RPC transactions is safe. Fixing commit: 9fc1b8729 (issue #459).
    supabaseRef.rpc.mockResolvedValue({data: null, error: null})
    const total = MAX_PATCHES_PER_SUPABASE_RPC * 2 + 1
    const patches = Array.from({length: total}, (_, i) => ({
      id: `block-${i}`,
      payload: {references_json: '[]'},
    }))

    await supabaseSink.applyPatches(patches)

    // ceil(total / cap) calls, none exceeding the cap, every patch shipped once.
    expect(supabaseRef.rpc).toHaveBeenCalledTimes(3)
    const shipped = supabaseRef.rpc.mock.calls.flatMap(
      call => (call[1] as {patches: Array<{id: string}>}).patches,
    )
    expect(shipped).toHaveLength(total)
    expect(shipped.map(p => p.id)).toEqual(patches.map(p => p.id))
    for (const call of supabaseRef.rpc.mock.calls) {
      expect((call[1] as {patches: unknown[]}).patches.length)
        .toBeLessThanOrEqual(MAX_PATCHES_PER_SUPABASE_RPC)
    }
  })

  it('propagates a P0002 SQLSTATE from the RPC for missing rows', async () => {
    // A patch whose id no longer exists server-side causes the RPC to
    // `RAISE EXCEPTION ... USING ERRCODE = 'P0002'` so the function's
    // transaction rolls back and partial sibling UPDATEs do NOT commit.
    // PostgREST surfaces the SQLSTATE on the JS error's `code` field;
    // `uploadErrorClassifier.isPermanentSqlState` recognises P0002 as
    // permanent so the orchestrator quarantines the tx.
    const missingRowError = Object.assign(
      new Error('apply_block_patches: missing block ids: block-a,block-c'),
      {code: 'P0002'},
    )
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: missingRowError})

    await expect(
      supabaseSink.applyPatches([
        {id: 'block-a', payload: {content: 'A2'}},
        {id: 'block-b', payload: {content: 'B2'}},
        {id: 'block-c', payload: {content: 'C2'}},
      ]),
    ).rejects.toMatchObject({
      code: 'P0002',
      message: expect.stringContaining('block-a'),
    })
  })

  it('propagates a Supabase error verbatim so classifyUploadError can route it', async () => {
    // A real PostgrestError (RLS denial, FK violation, transport blip)
    // must reach the orchestrator with its `code`/`message` intact —
    // those are the inputs classifyUploadError keys off.
    const rlsError = Object.assign(new Error('row-level security'), {code: '42501'})
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: rlsError})

    await expect(
      supabaseSink.applyPatches([{id: 'block-a', payload: {content: 'A2'}}]),
    ).rejects.toMatchObject({code: '42501'})
  })

  it('threads the response HTTP status onto a codeless 4xx so it classifies ambiguous (#190)', async () => {
    // Production shape: a non-JSON 4xx reaches postgrest-js as `{message: body}`
    // with NO `code` of its own, and the HTTP status lives as a SIBLING of
    // `{error}` in the response tuple — never on the error object. The old sink
    // dropped that status on re-throw, so the classifier's 4xx branch was dead
    // and PowerSync retried the same batch forever (queue jam). Threading the
    // status through lets the classifier see it: a codeless non-retryable 4xx
    // is `ambiguous` — a suspected-permanent client error we can't confirm from
    // a code, so it gets a retry budget then quarantine. Note: unlike the
    // standalone classifier tests, this error carries no `.status` of its own —
    // it gets one only because the sink threads it (the production shape).
    // Fixing commit: 71bd72efe (issue #459).
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: {message: 'Bad Request'}, status: 400})

    const thrown = await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'B'}},
    ]).catch((err: unknown) => err)

    expect(thrown).toMatchObject({status: 400, message: 'Bad Request'})
    expect(classifyUploadError(thrown)).toBe('ambiguous')
  })

  it('throws a named Error, so the upload status shows its message rather than "Non-Error rejection"', async () => {
    // postgrest-js (non-throwing mode) hands every failure back as a PLAIN
    // object with no `name`. PowerSync's worker serializes a thrown value without
    // a string `name` as the generic "Non-Error rejection", discarding the
    // message. This is the shape a request aborted by the upload deadline takes.
    const aborted = {
      message: 'TimeoutError: signal timed out',
      details: '',
      hint: 'Request was aborted (timeout or manual cancellation)',
      code: '',
    }
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: aborted, status: 0})

    const thrown = await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'B'}},
    ]).catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(Error)
    expect(thrown).toMatchObject({...aborted, name: 'PostgrestError', status: 0})
    expect(classifyUploadError(thrown)).toBe('transient')
  })

  it('falls back to the whole body as the message when an error body has no string message', async () => {
    // postgrest-js returns any JSON error body as is, e.g. a gateway's own shape.
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: {error: 'upstream unavailable'}, status: 503})

    const thrown = await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'B'}},
    ]).catch((err: unknown) => err)

    expect(thrown).toBeInstanceOf(Error)
    expect((thrown as Error).message).toContain('upstream unavailable')
    expect(classifyUploadError(thrown)).toBe('transient')
  })

  it('retries an ambiguous codeless 4xx across the budget, then quarantines it (#190)', async () => {
    // A codeless non-retryable 4xx is `ambiguous`: we can't confirm it's
    // permanent from a code, so the orchestrator retries it across a few upload
    // passes (absorbing a transient blip) and quarantines it only once the
    // budget is spent — instead of dropping it immediately or jamming the queue
    // forever. The shared `attempts` map models the per-connector counter that
    // survives across passes; each call here is one PowerSync upload pass over
    // the same still-queued tx.
    supabaseRef.rpc.mockResolvedValue({data: null, error: {message: 'Bad Request'}, status: 400})
    const attempts = new Map<number, number>()
    const recordRejection = vi.fn<UploadDeps['recordRejection']>().mockResolvedValue(undefined)
    const deps: UploadDeps = {
      applyOperations: (db, ops) => __applyCompactedBlockOperationsForTest(db, ops, supabaseSink),
      recordRejection,
    }
    const onePass = () => {
      const tx = fakeTx(7, [crudEntry(1, UpdateType.PATCH, 'blocks', 'block-a', 7, {content: 'B'})])
      const run = __uploadTransactionsWithFallbackForTest(
        fakeDb, [tx] as unknown as CrudTransaction[], deps, attempts,
      )
      return {tx, run}
    }

    // The first BUDGET-1 passes re-throw (retry) and never quarantine.
    for (let pass = 1; pass < AMBIGUOUS_RETRY_BUDGET; pass++) {
      const {tx, run} = onePass()
      await expect(run).rejects.toMatchObject({status: 400})
      expect(tx.completed).toBe(false)
    }
    expect(recordRejection).not.toHaveBeenCalled()

    // The final pass exhausts the budget → quarantine: recorded + completed,
    // no re-throw. The threaded status survives to the rejection record.
    const {tx, run} = onePass()
    await run
    expect(recordRejection).toHaveBeenCalledTimes(1)
    expect(recordRejection.mock.calls[0]?.[2]).toMatchObject({status: 400})
    expect(tx.completed).toBe(true)
  })

  it('resets the ambiguous budget after a successful pass (a recovered tx gets a fresh budget)', async () => {
    // forgetAmbiguousAttempts clears the per-tx counter on a successful pass,
    // so a tx that flaps — ambiguous a few times, then succeeds, then later
    // goes ambiguous again — gets a FRESH budget rather than being quarantined
    // early off a stale count.
    const attempts = new Map<number, number>()
    const recordRejection = vi.fn<UploadDeps['recordRejection']>().mockResolvedValue(undefined)
    const deps: UploadDeps = {
      applyOperations: (db, ops) => __applyCompactedBlockOperationsForTest(db, ops, supabaseSink),
      recordRejection,
    }
    const onePass = () => {
      const tx = fakeTx(9, [crudEntry(1, UpdateType.PATCH, 'blocks', 'block-a', 9, {content: 'B'})])
      const run = __uploadTransactionsWithFallbackForTest(
        fakeDb, [tx] as unknown as CrudTransaction[], deps, attempts,
      )
      return {tx, run}
    }

    // Two ambiguous passes — the counter climbs to 2, short of the budget.
    supabaseRef.rpc.mockResolvedValue({data: null, error: {message: 'Bad Request'}, status: 400})
    for (let i = 0; i < 2; i++) {
      await expect(onePass().run).rejects.toMatchObject({status: 400})
    }
    expect(attempts.get(9)).toBe(2)

    // A successful pass clears the counter.
    supabaseRef.rpc.mockResolvedValue({data: null, error: null})
    const recovered = onePass()
    await recovered.run
    expect(recovered.tx.completed).toBe(true)
    expect(attempts.has(9)).toBe(false)

    // Ambiguous again → fresh budget: the first failure re-throws (count back to
    // 1) and does NOT quarantine off the old near-exhausted count.
    supabaseRef.rpc.mockResolvedValue({data: null, error: {message: 'Bad Request'}, status: 400})
    const reflapped = onePass()
    await expect(reflapped.run).rejects.toMatchObject({status: 400})
    expect(recordRejection).not.toHaveBeenCalled()
    expect(reflapped.tx.completed).toBe(false)
    expect(attempts.get(9)).toBe(1)
  })

  it('retries a codeless 401 instead of dropping the write (expired session is not permanent) (#190)', async () => {
    // The flip side of the codeless-4xx fix: an expired / not-yet-refreshed
    // session surfaces as a codeless 401 whose status arrives only on the
    // response sibling. It must stay transient — the orchestrator re-throws so
    // PowerSync retries once the token refreshes, and the tx is neither
    // recorded nor completed. Dropping it would lose a valid edit over a
    // transient credentials problem, the exact silent-data-loss the classifier
    // is built to avoid.
    supabaseRef.rpc.mockResolvedValue({data: null, error: {message: 'JWT expired'}, status: 401})
    const tx = fakeTx(1, [crudEntry(1, UpdateType.PATCH, 'blocks', 'block-a', 1, {content: 'B'})])
    const recordRejection = vi.fn<UploadDeps['recordRejection']>().mockResolvedValue(undefined)

    await expect(
      __uploadTransactionsWithFallbackForTest(
        fakeDb,
        [tx] as unknown as CrudTransaction[],
        {
          applyOperations: (db, ops) => __applyCompactedBlockOperationsForTest(db, ops, supabaseSink),
          recordRejection,
        },
      ),
    ).rejects.toMatchObject({status: 401})

    expect(recordRejection).not.toHaveBeenCalled()
    expect(tx.completed).toBe(false)
  })

  it('is a no-op when given an empty patches array', async () => {
    // Defence in depth: applyCompactedBlockOperations already guards
    // the empty-patches case, but the sink itself must also skip the
    // round trip when handed an empty array (e.g. a future caller).
    await supabaseSink.applyPatches([])
    expect(supabaseRef.rpc).not.toHaveBeenCalled()
  })
})

// ===========================================================================
// applyBlockCreates — insert-or-touch RPC wire shape + chunking.
//
// CREATEs ship via `apply_block_creates` (ON CONFLICT DO UPDATE SET updated_at =
// blocks.updated_at — a no-op touch that echoes the server row to heal an
// insert-or-skip phantom). Same statement-timeout guard as apply_block_patches:
// a bulk import / schema reprojection lands as one big tx, so the per-RPC row
// count is capped. The cross-chunk ordering guarantee is load-bearing.
// ===========================================================================

describe('applyBlockCreates — RPC wire + chunking', () => {
  beforeEach(() => {
    supabaseRef.rpc.mockReset()
  })

  it('ships a batch as one rpc("apply_block_creates", {creates}) call', async () => {
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: null})

    await supabaseSink.createRows([
      {id: 'block-a', workspace_id: 'w', content: 'A'},
      {id: 'block-b', workspace_id: 'w', content: 'B'},
    ])

    expect(supabaseRef.rpc).toHaveBeenCalledTimes(1)
    expect(supabaseRef.rpc).toHaveBeenCalledWith('apply_block_creates', {
      creates: [
        {id: 'block-a', workspace_id: 'w', content: 'A'},
        {id: 'block-b', workspace_id: 'w', content: 'B'},
      ],
    })
  })

  it('chunks an oversized create batch into capped RPC calls, order preserved across chunks', async () => {
    // A parent never lands in a later chunk than its child — each chunk is a
    // separate RPC = separate transaction, and the parent self-FK is only
    // DEFERRABLE within one transaction.
    supabaseRef.rpc.mockResolvedValue({data: null, error: null})
    const total = MAX_CREATES_PER_SUPABASE_RPC * 2 + 1
    const rows = Array.from({length: total}, (_, i) => ({
      id: `block-${i}`, workspace_id: 'w', parent_id: null, content: `c${i}`,
    }))

    await supabaseSink.createRows(rows)

    // ceil(total / cap) calls, none exceeding the cap, every create shipped once
    // in the original (topologically-stable) order.
    expect(supabaseRef.rpc).toHaveBeenCalledTimes(3)
    const shipped = supabaseRef.rpc.mock.calls.flatMap(
      call => (call[1] as {creates: Array<{id: string}>}).creates,
    )
    expect(shipped).toHaveLength(total)
    expect(shipped.map(r => r.id)).toEqual(rows.map(r => r.id))
    for (const call of supabaseRef.rpc.mock.calls) {
      expect((call[1] as {creates: unknown[]}).creates.length)
        .toBeLessThanOrEqual(MAX_CREATES_PER_SUPABASE_RPC)
    }
  })

  it('is a no-op when given an empty create array', async () => {
    await supabaseSink.createRows([])
    expect(supabaseRef.rpc).not.toHaveBeenCalled()
  })

  // Each RPC is one server transaction, and the server keeps the FIRST create of
  // an id. A block and the rows created under it must land in the same one, or
  // a peer's upload between two RPCs can win the block while this device wins
  // its children (or the reverse) — the property machinery under a block two
  // devices both created is what that splits apart.
  it('keeps a new block and the rows created under it in one RPC', async () => {
    supabaseRef.rpc.mockResolvedValue({data: null, error: null})
    const singles = Array.from({length: MAX_CREATES_PER_SUPABASE_RPC - 1}, (_, i) => ({
      id: `single-${i}`, workspace_id: 'w', parent_id: null, content: `s${i}`,
    }))
    const family = [
      {id: 'owner', workspace_id: 'w', parent_id: null, content: 'owner'},
      {id: 'field', workspace_id: 'w', parent_id: 'owner', content: 'field'},
      {id: 'value', workspace_id: 'w', parent_id: 'field', content: 'value'},
    ]

    await supabaseSink.createRows([...singles, ...family])

    const calls = supabaseRef.rpc.mock.calls.map(
      call => (call[1] as {creates: Array<{id: string}>}).creates.map(row => row.id))
    expect(calls).toHaveLength(2)
    expect(calls.find(ids => ids.includes('owner'))).toEqual(['owner', 'field', 'value'])
  })

  it('splits a subtree bigger than one RPC only between whole child subtrees, parents first', async () => {
    supabaseRef.rpc.mockResolvedValue({data: null, error: null})
    const messages = Math.ceil(MAX_CREATES_PER_SUPABASE_RPC / 3) + 10
    const rows: Array<{id: string; workspace_id: string; parent_id: string | null; content: string}> =
      [{id: 'day', workspace_id: 'w', parent_id: null, content: 'day'}]
    for (let i = 0; i < messages; i++) {
      rows.push(
        {id: `m${i}`, workspace_id: 'w', parent_id: 'day', content: 'message'},
        {id: `m${i}-field`, workspace_id: 'w', parent_id: `m${i}`, content: 'field'},
        {id: `m${i}-value`, workspace_id: 'w', parent_id: `m${i}-field`, content: 'value'},
      )
    }

    await supabaseSink.createRows(rows)

    const calls = supabaseRef.rpc.mock.calls.map(
      call => (call[1] as {creates: Array<{id: string}>}).creates.map(row => row.id))
    expect(calls.length).toBeGreaterThan(1)
    const chunkOf = new Map(calls.flatMap((ids, chunk) => ids.map(id => [id, chunk] as const)))
    expect(chunkOf.size).toBe(rows.length)
    for (let i = 0; i < messages; i++) {
      expect(chunkOf.get(`m${i}-field`)).toBe(chunkOf.get(`m${i}`))
      expect(chunkOf.get(`m${i}-value`)).toBe(chunkOf.get(`m${i}`))
      expect(chunkOf.get('day')!).toBeLessThanOrEqual(chunkOf.get(`m${i}`)!)
    }
    for (const ids of calls) expect(ids.length).toBeLessThanOrEqual(MAX_CREATES_PER_SUPABASE_RPC)
  })
})

// ===========================================================================
// defaultBlockUploadSink.createRows / deleteRow — status threading (#190).
//
// The status-threading fix touches all three sinks. The CREATE sink ships via
// the `apply_block_creates` RPC and the DELETE sink via `.from().delete()`, so
// both need coverage proving they thread the response HTTP status onto the thrown
// error. Drive them through the real default sink (no stubSink) so a regression
// to a bare `throw error` — which would re-open the dead-status hole #190 closed
// — is caught.
// ===========================================================================

describe('defaultBlockUploadSink create/delete — status threading', () => {
  beforeEach(() => {
    supabaseRef.from.mockReset()
    supabaseRef.rpc.mockReset()
  })

  it('threads the response HTTP status onto a codeless 4xx from the CREATE sink', async () => {
    // Fixing commit: 71bd72efe (issue #459).
    supabaseRef.rpc.mockResolvedValue({data: null, error: {message: 'Bad Request'}, status: 400})

    const thrown = await __applyCompactedBlockOperationsForTest(
      fakeDatabase,
      [{kind: 'create', id: 'block-a', payload: {id: 'block-a', content: 'A'}, order: 0}],
      supabaseSink,
    ).catch((err: unknown) => err)

    expect(supabaseRef.rpc).toHaveBeenCalledWith('apply_block_creates', {
      creates: [{id: 'block-a', content: 'A'}],
    })
    expect(thrown).toMatchObject({status: 400, message: 'Bad Request'})
    expect(classifyUploadError(thrown)).toBe('ambiguous')
  })

  it('threads the response HTTP status onto a codeless 4xx from the DELETE sink', async () => {
    // Fixing commit: 71bd72efe (issue #459).
    const eq = vi.fn(() => request({data: null, error: {message: 'Bad Request'}, status: 400}))
    const del = vi.fn().mockReturnValue({eq})
    supabaseRef.from.mockReturnValue({delete: del})

    const thrown = await __applyCompactedBlockOperationsForTest(
      fakeDatabase,
      [{kind: 'delete', id: 'block-a', order: 0}],
      supabaseSink,
    ).catch((err: unknown) => err)

    expect(thrown).toMatchObject({status: 400, message: 'Bad Request'})
    expect(classifyUploadError(thrown)).toBe('ambiguous')
  })
})

// ===========================================================================
// recordRejectionToTable — atomic + idempotent quarantine record.
//
// Quarantine is `recordRejection(...)` then a SEPARATE `complete()`. If the
// per-entry INSERTs ran outside a transaction, a mid-loop failure would leave
// partial rows and (since complete() never runs) the tx would be re-recorded
// on the next pass → duplicate ps_crud_rejected rows / a jam. These tests pin
// that the whole record runs in one writeTransaction (atomic) in which each
// entry replaces its own earlier record (idempotent re-record).
// ===========================================================================

describe('recordRejectionToTable — atomic + idempotent', () => {
  const collectWrites = () => {
    const calls: Array<{sql: string; params: unknown[]}> = []
    let writeTxCount = 0
    const directExecute = vi.fn()
    const db = {
      execute: directExecute,
      writeTransaction: async (
        cb: (tx: {execute: (sql: string, params: unknown[]) => Promise<unknown>}) => Promise<unknown>,
      ) => {
        writeTxCount++
        return cb({
          execute: async (sql: string, params: unknown[]) => {
            calls.push({sql, params})
            return undefined
          },
        })
      },
    } as unknown as CommonPowerSyncDatabase
    return {db, calls, directExecute, writeTxCount: () => writeTxCount}
  }

  it('records every entry in one writeTransaction', async () => {
    // Fixing commit: 267558e29 (issue #459).
    const {db, calls, directExecute, writeTxCount} = collectWrites()
    const tx = fakeTx(42, [
      crudEntry(1, UpdateType.PATCH, 'blocks', 'block-a', 42, {content: 'A'}),
      crudEntry(2, UpdateType.PATCH, 'blocks', 'block-b', 42, {content: 'B'}),
    ])
    const err = Object.assign(new Error('Bad Request'), {status: 400})

    await __recordRejectionToTableForTest(db, tx as unknown as CrudTransaction, err)

    // One atomic transaction; nothing written via the non-transactional execute.
    expect(writeTxCount()).toBe(1)
    expect(directExecute).not.toHaveBeenCalled()
    // One INSERT per entry, carrying the entry's clientId as original_id.
    const inserts = calls.filter(c => /INSERT INTO ps_crud_rejected/.test(c.sql))
    expect(inserts).toHaveLength(2)
    expect(inserts.map(c => c.params[0])).toEqual([1, 2]) // original_id = clientId
    expect(inserts.every(c => c.params[1] === 42)).toBe(true) // tx_id
  })

  it('keeps a PostgREST error envelope in error_message, which the rejection dialog parses', async () => {
    const fkViolation = {
      message: 'insert or update on table "blocks" violates foreign key constraint',
      details: 'Key (parent_id) is not present in table "blocks".',
      hint: 'Create the parent first',
      code: '23503',
    }
    supabaseRef.rpc.mockResolvedValueOnce({data: null, error: fkViolation, status: 409})
    const thrown = await supabaseSink.applyPatches([
      {id: 'block-a', payload: {content: 'B'}},
    ]).catch((err: unknown) => err)
    const {db, calls} = collectWrites()
    const tx = fakeTx(42, [crudEntry(1, UpdateType.PATCH, 'blocks', 'block-a', 42, {content: 'B'})])

    await __recordRejectionToTableForTest(db, tx as unknown as CrudTransaction, thrown)

    const [, , , errorCode, errorMessage] = calls.find(c => /INSERT/.test(c.sql))!.params
    expect(errorCode).toBe('23503')
    expect(JSON.parse(errorMessage as string)).toMatchObject(fkViolation)
  })
})

describe('recordRejectionToTable — which records it replaces', () => {
  let fixture: TestDb
  beforeAll(async () => { fixture = await createTestDb() })
  beforeEach(async () => { await resetTestDb(fixture.db) })
  afterAll(async () => { await fixture.cleanup() })

  it('replaces its own on a re-run, and keeps one a partial retry left under the same transaction', async () => {
    const record = (clientId: number, blockId: string) => __recordRejectionToTableForTest(
      fixture.db,
      fakeTx(42, [crudEntry(clientId, UpdateType.PATCH, 'blocks', blockId, 42, {content: 'A'})]) as unknown as CrudTransaction,
      new Error('refused'),
    )
    await record(1, 'left-behind')
    await record(7, 'requeued')
    await record(7, 'requeued')

    expect(await fixture.db.getAll('SELECT original_id, tx_id FROM ps_crud_rejected ORDER BY id'))
      .toEqual([{original_id: 1, tx_id: 42}, {original_id: 7, tx_id: 42}])
  })
})

describe('uploadData — malformed workspace envelopes', () => {
  let fixture: TestDb
  beforeAll(async () => { fixture = await createTestDb() })
  beforeEach(async () => {
    await resetTestDb(fixture.db)
    supabaseRef.rpc.mockReset().mockResolvedValue({data: null, error: null})
  })
  afterAll(async () => { await fixture.cleanup() })

  it.each(['PUT', 'PATCH'])('quarantines the original %s transaction and drains the valid same-block edit behind it', async op => {
    const malformed = {op, type: 'blocks', id: 'item', data: {content: 'preserve this', base_updated_at: 17}}
    const sibling = {op: 'PATCH', type: 'blocks', id: 'sibling', data: {workspace_id: 'ws', content: 'same transaction'}}
    // Two PATCHes for the same block compact across transactions: the later
    // workspace_id must never legitimize the earlier envelope.
    const valid = {op: 'PATCH', type: 'blocks', id: 'item', data: {workspace_id: 'ws', updated_at: 20}}
    for (const [txId, row] of [[1, malformed], [1, sibling], [2, valid]] as const) {
      await fixture.db.execute('INSERT INTO ps_crud (tx_id, data) VALUES (?, ?)', [txId, JSON.stringify(row)])
    }
    const original = await fixture.db.getAll<{original_id: number, tx_id: number, data: string}>(
      'SELECT id AS original_id, tx_id, data FROM ps_crud WHERE tx_id = 1 ORDER BY id',
    )
    expect(original.map(row => JSON.parse(row.data))).toEqual([malformed, sibling])

    const connector = createPowerSyncConnector({
      userId: 'user-a', dbFilename: 'upload-test', encryption: {getWorkspaceMode: () => 'none', getCek: async () => null},
    })
    await connector.uploadData(fixture.db)

    const rejected = await fixture.db.getAll(
      'SELECT original_id, tx_id, data, error_message FROM ps_crud_rejected ORDER BY original_id',
    )
    expect(rejected).toEqual(original.map(row => ({...row, error_message: expect.stringContaining('workspace_id')})))
    expect(await fixture.db.getAll('SELECT id FROM ps_crud')).toEqual([])
    expect(supabaseRef.rpc.mock.calls).toEqual([['apply_block_patches', {patches: [{id: valid.id, ...valid.data}]}]])
  })
})

describe('uploadData — a U+0000 queued before content was cleaned on write', () => {
  let fixture: TestDb
  beforeAll(async () => { fixture = await createTestDb() })
  beforeEach(async () => {
    await resetTestDb(fixture.db)
    supabaseRef.rpc.mockReset().mockResolvedValue({data: null, error: null})
  })
  afterAll(async () => { await fixture.cleanup() })

  // Postgres refuses the character in a jsonb argument, and with it every row of the request.
  it.each([
    ['PUT', 'creates'],
    ['PATCH', 'patches'],
  ])('is replaced in the content of a %s, and nothing else in the row changes', async (op, argument) => {
    const data = {workspace_id: 'ws', content: 'a\u0000b', properties_json: JSON.stringify({note: 'c\u0000d'})}
    await fixture.db.execute('INSERT INTO ps_crud (tx_id, data) VALUES (1, ?)', [
      JSON.stringify({op, type: 'blocks', id: 'item', data})])

    await createPowerSyncConnector({
      userId: 'user-a', dbFilename: 'upload-nul', encryption: {getWorkspaceMode: () => 'none', getCek: async () => null},
    }).uploadData(fixture.db)

    expect(supabaseRef.rpc.mock.calls.map(([, args]) => args)).toEqual([{[argument]: [{id: 'item', ...data, content: 'a\uFFFDb'}]}])
  })
})

describe('uploadData — one pass per database at a time', () => {
  /** The upload queue as the connector reads it: completing a transaction
   *  drains it and everything queued before it. */
  const uploadQueue = () => {
    const queued: CrudTransaction[] = []
    const enqueue = (transactionId: number, entries: CrudEntry[]) => {
      const tx = {
        transactionId,
        crud: entries,
        complete: async () => { queued.splice(0, queued.indexOf(tx) + 1) },
      } as unknown as CrudTransaction
      queued.push(tx)
    }
    const database = {
      getCrudTransactions: () => ({
        [Symbol.asyncIterator]: () => {
          const snapshot = [...queued]
          return {next: async () => snapshot.length > 0
            ? {done: false as const, value: snapshot.shift()!}
            : {done: true as const, value: undefined}}
        },
      }),
    } as unknown as CommonPowerSyncDatabase
    return {database, enqueue, queued}
  }

  /** The patches each `apply_block_patches` request carried, in send order. */
  const sentPatches = () => supabaseRef.rpc.mock.calls.map(([, body]) => body.patches)
  const landed = {data: null, error: null}
  const encryption = {getWorkspaceMode: () => 'none' as const, getCek: async () => null}

  beforeEach(() => {
    supabaseRef.rpc.mockReset()
    supabaseRef.deadlines.length = 0
    supabaseRef.authorizations.length = 0
    supabaseRef.signedIn = 'user-a'
  })
  afterEach(() => { supabaseRef.signedIn = 'user-a' })

  it('holds a second pass until the request already in flight has landed', async () => {
    const dbFilename = `upload-lock-${crypto.randomUUID()}`
    const {database, enqueue} = uploadQueue()
    let landFirst!: () => void
    supabaseRef.rpc
      .mockReturnValueOnce(new Promise(resolve => { landFirst = () => resolve(landed) }))
      .mockResolvedValue(landed)
    const {uploadData} = createPowerSyncConnector({userId: 'user-a', dbFilename, encryption})

    enqueue(1, [patch(1, 'block-a', {workspace_id: 'w', content: 'it ', base_updated_at: 100}, 1)])
    const abandonedPass = uploadData(database)
    await vi.waitFor(() => expect(sentPatches()).toHaveLength(1))
    // Unloading the tab would release the lock under this request.
    expect(isTabHeld()).toBe(true)

    // The SDK stopped waiting on that pass and starts another, with a later
    // edit queued behind the one still in flight.
    enqueue(2, [patch(2, 'block-a', {workspace_id: 'w', content: 'it m', base_updated_at: 200}, 2)])
    const nextPass = uploadData(database)
    await vi.waitFor(async () => {
      const {pending = []} = await navigator.locks.query()
      expect(sentPatches().length > 1 || pending.some(lock => lock.name === uploadLockName(dbFilename))).toBe(true)
    })
    expect(sentPatches()).toHaveLength(1)

    // Another database's uploads are not behind it.
    const other = uploadQueue()
    other.enqueue(3, [patch(3, 'block-b', {workspace_id: 'w', content: 'elsewhere'}, 3)])
    await createPowerSyncConnector({userId: 'user-a', dbFilename: `${dbFilename}-other`, encryption}).uploadData(other.database)

    landFirst()
    await Promise.all([abandonedPass, nextPass])
    expect(isTabHeld()).toBe(false)
    expect(sentPatches()).toEqual([
      [{id: 'block-a', workspace_id: 'w', content: 'it ', base_updated_at: 100}],
      [{id: 'block-b', workspace_id: 'w', content: 'elsewhere'}],
      [{id: 'block-a', workspace_id: 'w', content: 'it m', base_updated_at: 200}],
    ])
  })

  it('bounds every upload request, and one that hit the bound is retried rather than quarantined', async () => {
    // What postgrest-js resolves with when the signal aborts the request.
    const aborted = {data: null, error: {message: 'TimeoutError: signal timed out', code: ''}, status: 0}
    supabaseRef.rpc.mockResolvedValue(aborted)
    const eq = vi.fn(() => request(aborted))
    supabaseRef.from.mockReturnValue({delete: () => ({eq})})

    const errors: unknown[] = []
    for (const op of [
      {kind: 'create', id: 'block-a', payload: {id: 'block-a'}, order: 0},
      {kind: 'patch', id: 'block-a', payload: {content: 'A'}, order: 0},
      {kind: 'delete', id: 'block-a', order: 0},
    ] satisfies CompactedBlockOperation[]) {
      errors.push(await __applyCompactedBlockOperationsForTest(fakeDatabase, [op], supabaseSink).catch((err: unknown) => err))
    }

    expect(supabaseRef.deadlines).toHaveLength(3)
    expect(supabaseRef.authorizations).toEqual(Array(3).fill('Bearer token-user-a'))
    expect(errors.map(classifyUploadError)).toEqual(['transient', 'transient', 'transient'])
  })
  describe('when the browser is signed in to another account', () => {
    const row = {workspace_id: 'w', content: 'mine'}

    it.each([
      ['a create', put(1, 'block-a', row)],
      ['a patch', patch(1, 'block-a', row)],
      ['a delete', del(1, 'block-a')],
    ])('keeps %s queued and sends nothing', async (_kind, entry) => {
      const {database, enqueue, queued} = uploadQueue()
      supabaseRef.rpc.mockResolvedValue(landed)
      supabaseRef.from.mockReset().mockReturnValue({delete: () => ({eq: () => request(landed)})})
      enqueue(1, [entry])
      supabaseRef.signedIn = 'user-b'

      const connector = createPowerSyncConnector({userId: 'user-a', dbFilename: 'account', encryption})
      const failure = await connector.uploadData(database).catch((err: unknown) => err)

      expect(classifyUploadError(failure)).toBe('transient')
      expect(String(failure)).toContain('Not signed in to the account')
      expect(supabaseRef.authorizations).toEqual([])
      expect(queued).toHaveLength(1)
    })

    it('stops between two requests of one pass, each sent under the token it checked', async () => {
      const {database, enqueue, queued} = uploadQueue()
      supabaseRef.rpc.mockImplementation(async () => {
        supabaseRef.signedIn = 'user-b'
        return landed
      })
      enqueue(1, Array.from({length: MAX_PATCHES_PER_SUPABASE_RPC + 1}, (_, i) => patch(i + 1, `block-${i}`, row)))

      const connector = createPowerSyncConnector({userId: 'user-a', dbFilename: 'account', encryption})
      await expect(connector.uploadData(database)).rejects.toThrow()

      expect(supabaseRef.authorizations).toEqual(['Bearer token-user-a'])
      expect(queued).toHaveLength(1)
    })

    it('hands the sync service no credentials', async () => {
      const connector = createPowerSyncConnector({userId: 'user-a', dbFilename: 'account', encryption})
      expect(await connector.fetchCredentials()).toMatchObject({token: 'token-user-a'})
      supabaseRef.signedIn = 'user-b'
      expect(await connector.fetchCredentials()).toBeNull()
    })
  })
})
