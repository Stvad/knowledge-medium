// @vitest-environment node
/**
 * Layout B observer — materialization core (design doc §9.2, D-2a).
 *
 * `materializeStagingRows` is the data-movement heart of the observer: it
 * turns `blocks_synced` staging rows into the app-visible plaintext `blocks`
 * table. Decrypt for e2ee-with-WK, copy-through for plaintext, leave staged
 * for not-yet-materializable, skip when a newer/pending local edit must win,
 * hard-delete on stream-exit. All writes leave `tx_context.source` NULL so
 * the upload-routing triggers skip them (no echo) while the derived-index
 * triggers (aliases/types/FTS) still fire.
 *
 * Tested against a real `@powersync/node` DB with the production schema, so
 * the source-gating and trigger interactions are the real ones.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { materializeStagingRows, STORED_CHILD_ELSEWHERE_SQL, STORED_PARENT_ELSEWHERE_SQL } from './materialize.js'
import { encodeForWire, type GetCek } from '@/sync/transform.js'
import { generateWorkspaceKeyBytes, importWorkspaceKey } from '@/sync/crypto/workspaceKey.js'
import type { BlockData } from '@/data/api'
import { setDevAssertionsEnabled } from '@/data/internals/devAssertions.js'
import type { PowerSyncDb } from '@/data/internals/commitPipeline.js'
import { constMat, noKey, stagingCiphertextParams, setupObserverTestDb } from './test/harness.js'

const blockData = (overrides: Partial<BlockData> = {}): BlockData => ({
  id: 'b1',
  workspaceId: 'ws-plain',
  parentId: null,
  orderKey: 'a0',
  content: 'hello',
  properties: {},
  references: [],
  createdAt: 1700000000000,
  updatedAt: 1700000000000,
  userUpdatedAt: 1700000000000,
  createdBy: 'user-1',
  updatedBy: 'user-1',
  deleted: false,
  ...overrides,
})

const { env, stageRow, seedLocalBlock, allBlocks, crudCount, queuePendingUpload } =
  setupObserverTestDb()

/** Wrap the test DB so a racing local write fires exactly once, AFTER the
 *  Phase-1 reads (which use the auto-commit `db`) but BEFORE the Phase-2 write
 *  transaction opens — the precise TOCTOU window the authoritative in-tx
 *  re-gate has to close. Everything else proxies straight through to the real
 *  DB, so the materialization runs against the production schema as usual. */
const racingDb = (real: PowerSyncDb, raceOnce: () => Promise<unknown>): PowerSyncDb => {
  let raced = false
  return new Proxy(real as object, {
    get(target, prop, receiver) {
      if (prop === 'writeTransaction') {
        return async (fn: Parameters<PowerSyncDb['writeTransaction']>[0]) => {
          if (!raced) { raced = true; await raceOnce() }
          return real.writeTransaction(fn)
        }
      }
      const value = Reflect.get(target, prop, receiver)
      return typeof value === 'function'
        ? (value as (...a: unknown[]) => unknown).bind(real)
        : value
    },
  }) as PowerSyncDb
}

/** The staging row's `needs_apply` flag — the drain's durable record of what it
 *  has and has not applied, which every one-way pass refuses on. */
const needsApply = async (id: string): Promise<number | null> =>
  (await env.db.getOptional<{needs_apply: number}>(
    'SELECT needs_apply FROM blocks_synced WHERE id = ?', [id],
  ))?.needs_apply ?? null

describe('materializeStagingRows — the needs_apply flag', () => {
  it('leaves the flag on a version that landed after this pass read the row', async () => {
    // Phase 1 reads staging OUTSIDE the write lock. A delivery that lands in
    // that window has already reset the flag — correctly, for a version nobody
    // has judged — and clearing by id alone would wipe that reset and leave the
    // newer row reading as applied while `blocks` holds the older content.
    await stageRow(blockData({ id: 'b1', content: 'v1', updatedAt: 5 }))

    const out = await materializeStagingRows(
      racingDb(env.db, () => stageRow(blockData({ id: 'b1', content: 'v2', updatedAt: 9 }))),
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual([])              // v1 is no longer staged, so not written
    expect(out.resolved).toEqual([])             // and nothing was marked applied
    expect(await needsApply('b1')).toBe(1)
  })

  it('puts the flag BACK when a row it ruled invisible becomes visible again', async () => {
    // The exemption is a decision about the current state, not a one-way
    // ratchet. A staged tombstone whose local row is also gone shows the block
    // to nobody, so the drain clears it — but if the local row comes back and
    // the tombstone still cannot be applied, that is a real gap again, and
    // nothing but this re-examines it short of a fresh delivery.
    await stageRow(blockData({ id: 'b1', deleted: true, updatedAt: 5 }))
    const deferred = { getMaterializability: constMat('defer'), getCek: noKey }

    const first = await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deferred)
    expect(first.resolved).toEqual(['b1'])
    expect(await needsApply('b1')).toBe(0)

    await seedLocalBlock(blockData({ id: 'b1', content: 'restored' }))
    const second = await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deferred)

    expect(second.resolved).toEqual([])
    // And it SAYS it put the flag back. This is the direction that makes a
    // rematerialization leave the gap bigger than it found it, so an operator
    // watching the count go up has something to attribute it to.
    expect(second.reflagged).toEqual(['b1'])
    expect(await needsApply('b1')).toBe(1)
  })

  it('clears the flag for a re-delivery `blocks` already holds, even while deferring', async () => {
    // Whether `blocks` is behind is answerable without knowing whether the
    // workspace can be materialized: equal NONZERO stamps mean identical
    // content (I1), so this row has nothing to apply on any path. Left flagged
    // it would be a durable gap with nothing in flight — and `defer` is not
    // only the locked-workspace case, it is also where a failed key-store read
    // lands, so an ordinary re-delivery can arrive in that window.
    await seedLocalBlock(blockData({ id: 'b1', content: 'v1', updatedAt: 5 }))
    await stageRow(blockData({ id: 'b1', content: 'v1', updatedAt: 5 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('defer'), getCek: noKey },
    )

    expect(out.deferred).toEqual(['b1'])
    expect(out.resolved).toEqual(['b1'])
    expect(await needsApply('b1')).toBe(0)
  })

  it('does not re-report a row whose flag was already clear', async () => {
    // `resolved` is the flag MOVING, not the decision that would have moved it.
    // The re-pass is the normal shape of a workspace rematerialization at
    // `scope: 'all'`, where every row is re-judged and almost none are behind —
    // counting decisions there would report a settled workspace as one this
    // pass had just repaired in full, which is the opposite diagnosis.
    await seedLocalBlock(blockData({ id: 'b1', content: 'v1', updatedAt: 5 }))
    await stageRow(blockData({ id: 'b1', content: 'v1', updatedAt: 5 }))
    const deps = { getMaterializability: constMat('copy'), getCek: noKey }

    const first = await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deps)
    expect(first.resolved).toEqual(['b1'])
    expect(await needsApply('b1')).toBe(0)

    // Same row, same decision, nothing left to clear.
    const second = await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deps)
    expect(second.skippedStale).toEqual(['b1'])
    expect(second.resolved).toEqual([])
    expect(await needsApply('b1')).toBe(0)
  })
})

describe('materializeStagingRows — copy-through (plaintext workspace)', () => {
  it('copies a staged plaintext row into blocks verbatim, with no upload echo', async () => {
    await stageRow(blockData({ content: 'plain text', properties: { alias: ['Inbox'] } }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    // before/after snapshot is captured for the invalidation layer.
    expect(out.snapshots.get('b1')).toMatchObject({
      before: null,
      after: { id: 'b1', content: 'plain text' },
    })
    expect(await allBlocks()).toEqual([
      { id: 'b1', content: 'plain text', properties_json: '{"alias":["Inbox"]}', updated_at: 1700000000000 },
    ])
    // source = NULL ⇒ no echo back to the upload queue.
    expect(await crudCount()).toBe(0)
    // Ungated derived-index triggers fired on the plaintext write.
    const aliases = await env.db.getAll<{ alias: string }>('SELECT alias FROM block_aliases')
    expect(aliases).toEqual([{ alias: 'Inbox' }])
  })
})

describe('materializeStagingRows — decrypt (e2ee workspace with WK)', () => {
  it('decrypts staged ciphertext into plaintext blocks and fires derived indexes', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const getCek: GetCek = async () => key

    const plain = blockData({
      id: 'enc1',
      workspaceId: 'ws-e2ee',
      content: 'secret note',
      properties: { alias: ['Secret'] },
    })
    const wire = await encodeForWire(
      {
        id: plain.id,
        workspace_id: plain.workspaceId,
        content: plain.content,
        properties_json: JSON.stringify(plain.properties),
        references_json: JSON.stringify(plain.references),
      },
      'e2ee',
      getCek,
    )
    await stageRow(plain, stagingCiphertextParams(plain, wire))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['enc1'], removed: [] },
      { getMaterializability: constMat('decrypt'), getCek },
    )

    expect(out.applied).toEqual(['enc1'])
    const rows = await env.db.getAll<{ content: string; properties_json: string }>(
      'SELECT content, properties_json FROM blocks WHERE id = ?', ['enc1'],
    )
    expect(rows).toEqual([{ content: 'secret note', properties_json: '{"alias":["Secret"]}' }])
    // Staging still holds the ciphertext (never plaintext on disk in the mirror).
    const staged = await env.db.getAll<{ content: string }>(
      'SELECT content FROM blocks_synced WHERE id = ?', ['enc1'],
    )
    expect(staged[0]!.content.startsWith('enc:v1:')).toBe(true)
    expect(await crudCount()).toBe(0)
    const aliases = await env.db.getAll<{ alias: string }>('SELECT alias FROM block_aliases')
    expect(aliases).toEqual([{ alias: 'Secret' }])
  })

  it('reads the key once per workspace per window, and again in the next window', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const sealer: GetCek = async () => key
    const getCek = vi.fn<GetCek>(async () => key)
    const ids = [['k1', 'ws-a'], ['k2', 'ws-a'], ['k3', 'ws-a'], ['k4', 'ws-b']] as const
    for (const [id, workspaceId] of ids) {
      const plain = blockData({id, workspaceId, content: `note ${id}`})
      const wire = await encodeForWire(
        {
          id, workspace_id: workspaceId, content: plain.content,
          properties_json: JSON.stringify(plain.properties),
          references_json: JSON.stringify(plain.references),
        },
        'e2ee',
        sealer,
      )
      await stageRow(plain, stagingCiphertextParams(plain, wire))
    }
    const window = {upserted: ids.map(([id]) => id), removed: []}
    const deps = {getMaterializability: constMat('decrypt'), getCek}

    const first = await materializeStagingRows(env.db, window, deps)
    expect(first.applied).toHaveLength(4)
    expect(getCek.mock.calls.map(([ws]) => ws).sort()).toEqual(['ws-a', 'ws-b'])

    getCek.mockClear()
    await materializeStagingRows(env.db, window, deps)
    expect(getCek.mock.calls.length).toBeGreaterThan(0)
  })
})

describe('materializeStagingRows — defer (not materializable yet)', () => {
  it('leaves the row staged and writes nothing to blocks', async () => {
    await stageRow(blockData({ id: 'locked', workspaceId: 'ws-locked' }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['locked'], removed: [] },
      { getMaterializability: constMat('defer'), getCek: noKey },
    )

    expect(out.deferred).toEqual(['locked'])
    expect(out.applied).toEqual([])
    expect(await allBlocks()).toEqual([])
    // It is NOT consumed from staging — a later drain re-processes it.
    const staged = await env.db.getAll('SELECT id FROM blocks_synced')
    expect(staged).toEqual([{ id: 'locked' }])
  })
})

describe('materializeStagingRows — skip-stale (local edit must win)', () => {
  it('skips when an unsent local edit is queued for the same id', async () => {
    await seedLocalBlock(blockData({ content: 'local edit', updatedAt: 100 }))
    await env.db.execute(
      "INSERT INTO ps_crud (tx_id, data) VALUES (1, json_object('op','PATCH','type','blocks','id',?,'data',json_object()))",
      ['b1'],
    )
    // Staging snapshot is even newer, but a pending upload always wins.
    await stageRow(blockData({ content: 'server snapshot', updatedAt: 999 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.skippedStale).toEqual(['b1'])
    expect((await allBlocks())[0]!.content).toBe('local edit')
  })

  // (The "non-pending strictly-newer local row" case is now split by write
  //  provenance — heal vs replay-protect — and covered at DB level in the
  //  "provenance gate" describe below, and exhaustively in reconcile.test.ts.)

  it('skips a pending-protected e2ee row WITHOUT decrypting it (undecryptable ciphertext cannot abort the batch)', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const getCek: GetCek = async () => key
    // Local row has an unsent edit queued (pending) → the gate skips it before
    // decrypt regardless of stamps. (Pending is the protection that still skips;
    // a merely newer-stamped non-pending local row would now apply.)
    await seedLocalBlock(blockData({ id: 'x', workspaceId: 'ws-e2ee', content: 'local', updatedAt: 500 }))
    await env.db.execute(
      "INSERT INTO ps_crud (tx_id, data) VALUES (1, json_object('op','PATCH','type','blocks','id',?,'data',json_object()))",
      ['x'],
    )
    // Staging holds *undecryptable* ciphertext — decodeFromWire would throw if
    // ever called — but the row is skipped before decrypt.
    const stale = blockData({ id: 'x', workspaceId: 'ws-e2ee', updatedAt: 200 })
    await stageRow(stale, stagingCiphertextParams(stale, {
      content: 'enc:v1:not-real-ciphertext',
      properties_json: 'enc:v1:not-real-ciphertext',
      references_json: 'enc:v1:not-real-ciphertext',
    }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['x'], removed: [] },
      { getMaterializability: constMat('decrypt'), getCek },
    )

    expect(out.skippedStale).toEqual(['x'])
    expect((await allBlocks())[0]!.content).toBe('local')
  })

  it('applies when the staging snapshot is strictly newer and nothing is pending', async () => {
    await seedLocalBlock(blockData({ content: 'old', updatedAt: 200 }))
    await stageRow(blockData({ content: 'new from server', updatedAt: 300 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect((await allBlocks())[0]!.content).toBe('new from server')
  })
})

describe('materializeStagingRows — an equal stamp is not an equal row (#1163)', () => {
  it('applies an equal-stamp row that differs from the local one', async () => {
    // A peer's write landed on a stamp this device already held: same version,
    // different row. Skipping it would keep the stale row on disk for good.
    await seedLocalBlock(blockData({ content: 'mine', updatedAt: 300 }))
    await stageRow(blockData({ content: 'theirs', updatedAt: 300, userUpdatedAt: 1 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect(await env.db.getAll('SELECT content, user_updated_at FROM blocks'))
      .toEqual([{ content: 'theirs', user_updated_at: 1 }])
  })

  it('writes nothing for an identical row — the echo of this device\'s own write', async () => {
    await seedLocalBlock(blockData({ updatedAt: 300 }))
    await stageRow(blockData({ updatedAt: 300 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.skippedStale).toEqual(['b1'])
    expect(out.applied).toEqual([])
    expect(out.snapshots.size).toBe(0)
  })

  it('compares an e2ee row after decoding it: identical is a no-op, differing applies', async () => {
    const key = await importWorkspaceKey(generateWorkspaceKeyBytes())
    const getCek: GetCek = async () => key
    const stageSealed = async (plain: BlockData) => {
      const wire = await encodeForWire({
        id: plain.id,
        workspace_id: plain.workspaceId,
        content: plain.content,
        properties_json: JSON.stringify(plain.properties),
        references_json: JSON.stringify(plain.references),
      }, 'e2ee', getCek)
      await stageRow(plain, stagingCiphertextParams(plain, wire))
    }
    const echo = blockData({ id: 'same', workspaceId: 'ws-e2ee', content: 'secret', updatedAt: 300 })
    await seedLocalBlock(echo)
    await stageSealed(echo)
    await seedLocalBlock(blockData({ id: 'diff', workspaceId: 'ws-e2ee', content: 'mine', updatedAt: 300 }))
    await stageSealed(blockData({ id: 'diff', workspaceId: 'ws-e2ee', content: 'theirs', updatedAt: 300 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['same', 'diff'], removed: [] },
      { getMaterializability: constMat('decrypt'), getCek },
    )

    expect(out.skippedStale).toEqual(['same'])
    expect(out.applied).toEqual(['diff'])
    expect(await allBlocks()).toMatchObject([
      { id: 'diff', content: 'theirs' }, { id: 'same', content: 'secret' },
    ])
  })
})

describe('materializeStagingRows — batched gate (mixed outcomes, chunked)', () => {
  it('keeps each id\'s gate state separate when the local reads are bulked across chunks', async () => {
    // The Phase-1/Phase-2 gate reads (local updated_at, pending uploads, before
    // rows) are bulked per batch rather than probed per row. Drive three ids to
    // three different outcomes in ONE pass, with a chunk size that splits them,
    // so a map that crossed an id with another's state would surface here.

    // apply: strictly-newer staging snapshot, no local row.
    await stageRow(blockData({ id: 'apply', content: 'fresh', updatedAt: 300 }))
    // apply: a strictly-newer NONZERO local row yields to the older server row
    // (no strictly-newer protection — the echo converges).
    await seedLocalBlock(blockData({
      id: 'newer', content: 'local newer', updatedAt: 500,
    }))
    await stageRow(blockData({ id: 'newer', content: 'stale server', updatedAt: 200 }))
    // skip: an unsent local edit is queued for this id (pending always wins).
    await seedLocalBlock(blockData({ id: 'pending', content: 'local pending', updatedAt: 100 }))
    await env.db.execute(
      "INSERT INTO ps_crud (tx_id, data) VALUES (1, json_object('op','PATCH','type','blocks','id',?,'data',json_object()))",
      ['pending'],
    )
    await stageRow(blockData({ id: 'pending', content: 'server snapshot', updatedAt: 999 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['apply', 'newer', 'pending'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
      { readChunkSize: 2 }, // 3 ids → 2 read chunks, so the bulk maps span a boundary
    )

    expect([...out.applied].sort()).toEqual(['apply', 'newer'])
    expect(out.skippedStale).toEqual(['pending'])
    const byId = Object.fromEntries((await allBlocks()).map(b => [b.id, b.content]))
    expect(byId).toEqual({ apply: 'fresh', newer: 'stale server', pending: 'local pending' })
  })
})

describe('materializeStagingRows — stamp-0 sentinel (deterministic-id shadow)', () => {
  // The headline fix. A deterministic-id default minted on read-as-absent is
  // stamped updated_at = 0 (the pristine sentinel); the server's authoritative
  // row is nonzero. The gate yields the 0-stamped local row to the server.

  it('heals: a 0-stamped pristine local default yields to the server row', async () => {
    await seedLocalBlock(blockData({ content: 'local default', updatedAt: 0 }))
    await stageRow(blockData({ content: 'real synced config', updatedAt: 200 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect((await allBlocks())[0]!.content).toBe('real synced config')
  })

  it('applies the server row over a strictly-newer NONZERO local row (echo converges)', async () => {
    // No more strictly-newer protection. A nonzero local row strictly newer than
    // an in-flight older delivery is either pending (guarded) or acked; this
    // non-pending one is an acked edit facing a stale replay. The gate applies
    // the older server row — a transient revert the upload echo (server stamp >=
    // local, via the floor+bump) converges. Pre-split this was "protected".
    await seedLocalBlock(blockData({ content: 'my edit', updatedAt: 500 }))
    await stageRow(blockData({ content: 'stale server', updatedAt: 200 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect((await allBlocks())[0]!.content).toBe('stale server')
  })
})

describe('materializeStagingRows — quarantine (undecryptable)', () => {
  it('quarantines a row whose ciphertext fails AEAD, still applying a valid sibling', async () => {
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

    const good = blockData({ id: 'good', workspaceId: 'ws-e2ee', content: 'ok' })
    const bad = blockData({ id: 'bad', workspaceId: 'ws-e2ee', content: 'corrupt' })
    await stageRow(good, stagingCiphertextParams(good, await enc(key, good)))
    // 'bad' is a well-formed enc:v1: envelope, but sealed under a DIFFERENT key,
    // so AEAD verification fails when opened with `key` — what a tampered or
    // direct-writer row looks like.
    await stageRow(bad, stagingCiphertextParams(bad, await enc(wrongKey, bad)))

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const out = await materializeStagingRows(
      env.db,
      { upserted: ['good', 'bad'], removed: [] },
      { getMaterializability: constMat('decrypt'), getCek: async () => key },
    )
    warn.mockRestore()

    expect(out.applied).toEqual(['good'])
    expect(out.quarantined).toEqual(['bad']) // skipped, not thrown
    expect(await env.db.getAll('SELECT id FROM blocks ORDER BY id')).toEqual([{ id: 'good' }])
  })
})

describe('materializeStagingRows — quarantine (unusable JSON)', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  const copyDeps = { getMaterializability: constMat('copy'), getCek: noKey }

  /** Stage `d` with `json` in its properties column, as a direct writer can. */
  const stageWithProperties = (d: BlockData, json: string) =>
    stageRow(d, stagingCiphertextParams(d, {
      content: d.content, properties_json: json, references_json: '[]',
    }))

  // The second is valid JSON to `JSON.parse`; only SQLite refuses the nesting.
  it.each([
    ['unparseable', '{'],
    ['nested past SQLite\'s limit', `{"x":${'['.repeat(1500)}${']'.repeat(1500)}}`],
  ])('applies the rest of the window when one row\'s JSON is %s', async (_, json) => {
    await stageRow(blockData({ id: 'a' }))
    await stageWithProperties(blockData({ id: 'bad' }), json)
    await stageRow(blockData({ id: 'z' }))

    const out = await materializeStagingRows(
      env.db, { upserted: ['a', 'bad', 'z'], removed: [] }, copyDeps,
    )

    expect(out.quarantined).toEqual(['bad'])
    expect(out.applied).toEqual(['a', 'z'])
    expect([...out.snapshots.keys()]).toEqual(['a', 'z'])
    expect([...out.resolved].sort()).toEqual(['a', 'z'])
    expect((await allBlocks()).map(row => row.id)).toEqual(['a', 'z'])
    expect(await needsApply('bad')).toBe(1)
    expect(await needsApply('a')).toBe(0)
  })

  it.each([
    ['properties', '{', '[]'],
    ['references', '{}', '['],
    // `json()` accepts JSON5 and would rewrite it.
    ['JSON5 properties', '{a:1}', '[]'],
    ['JSON5 references', '{}', '[{id:"t",alias:"T"}]'],
  ])('refuses a tombstone with unreadable %s in a bulk window, where no trigger reads it', async (_, properties, references) => {
    const tombstone = blockData({ id: 'bad', deleted: true })
    await stageRow(tombstone, stagingCiphertextParams(tombstone, {
      content: 'x', properties_json: properties, references_json: references,
    }))
    const out = await materializeStagingRows(
      env.db, { upserted: ['bad'], removed: [] }, copyDeps, { bulkLoadWorkspaceIds: ['ws-plain'] },
    )

    expect(out.quarantined).toEqual(['bad'])
    expect(await allBlocks()).toEqual([])
  })

  // Valid JSON that no reader of these columns can use: a same-tx processor
  // that meets it throws, which refuses edits to OTHER blocks.
  it.each([
    ['null properties', 'null', '[]'],
    ['array properties', '[]', '[]'],
    ['object references', '{}', '{"a":{"id":"t","alias":"T"}}'],
    ['a null reference', '{}', '[null]'],
    ['a string reference', '{}', JSON.stringify(['{"id":"t","alias":"T"}'])],
    ['an array reference', '{}', '[["t"]]'],
    ['a reference with no id', '{}', '[{"alias":"T"}]'],
    ['a reference with a numeric id', '{}', '[{"id":1,"alias":"T"}]'],
    ['a reference with no alias', '{}', '[{"id":"t"}]'],
    ['a reference whose repeated key parses to a number', '{}', '[{"id":"t","alias":"T","alias":1}]'],
    ['a reference with an object for a source field', '{}', '[{"id":"t","alias":"T","sourceField":{}}]'],
    ['one bad reference among good ones', '{}', '[{"id":"t","alias":"T"},{"id":"u"}]'],
  ])('sets aside a row with %s, applying the rest of the window', async (_, properties, references) => {
    const bad = blockData({ id: 'bad' })
    await stageRow(bad, stagingCiphertextParams(bad, {
      content: 'x', properties_json: properties, references_json: references,
    }))
    const good = blockData({ id: 'good', properties: { k: null }, references: [{ id: 't', alias: 'T', sourceField: 'f' }] })
    await stageRow(good)

    const out = await materializeStagingRows(env.db, { upserted: ['bad', 'good'], removed: [] }, copyDeps)

    expect(out.quarantined).toEqual(['bad'])
    expect(out.applied).toEqual(['good'])
    expect((await allBlocks()).map(row => row.id)).toEqual(['good'])
    expect(await needsApply('bad')).toBe(1)
  })

  it('leaves no gap for a refused deletion of a block this device never had', async () => {
    const tombstone = blockData({ id: 'bad', deleted: true })
    await stageRow(tombstone, stagingCiphertextParams(tombstone, {
      content: 'x', properties_json: '{}', references_json: '[{"id":"t"}]',
    }))
    const out = await materializeStagingRows(env.db, { upserted: ['bad'], removed: [] }, copyDeps)
    expect(out.quarantined).toEqual(['bad'])
    expect(await needsApply('bad')).toBe(0)
  })

  it('keeps the local version, and reports the flag it raises on an already-settled row', async () => {
    await seedLocalBlock(blockData({ id: 'bad', content: 'good version' }))
    await stageWithProperties(blockData({ id: 'bad', content: 'x', updatedAt: 1700000000001 }), '{')
    await env.db.execute('UPDATE blocks_synced SET needs_apply = 0 WHERE id = ?', ['bad'])

    const out = await materializeStagingRows(env.db, { upserted: ['bad'], removed: [] }, copyDeps)

    expect(out.reflagged).toEqual(['bad'])
    expect(out.resolved).toEqual([])
    expect(await needsApply('bad')).toBe(1)
    expect((await allBlocks()).map(row => row.content)).toEqual(['good version'])
  })

  it('applies the row once valid bytes arrive', async () => {
    await stageWithProperties(blockData({ id: 'bad' }), '{')
    await materializeStagingRows(env.db, { upserted: ['bad'], removed: [] }, copyDeps)

    await stageRow(blockData({ id: 'bad', content: 'repaired', updatedAt: 1700000000001 }))
    const out = await materializeStagingRows(env.db, { upserted: ['bad'], removed: [] }, copyDeps)

    expect(out.applied).toEqual(['bad'])
    expect(await needsApply('bad')).toBe(0)
  })

  it('fails the whole window on any other write error, leaving every row flagged', async () => {
    await stageRow(blockData({ id: 'a' }))
    await stageRow(blockData({ id: 'b' }))
    await env.db.execute(`
      CREATE TRIGGER test_disk_full BEFORE INSERT ON blocks WHEN NEW.id = 'b'
      BEGIN SELECT RAISE(ABORT, 'database or disk is full'); END`)
    try {
      await expect(materializeStagingRows(
        env.db, { upserted: ['a', 'b'], removed: [] }, copyDeps,
      )).rejects.toThrow(/disk is full/)
    } finally {
      await env.db.execute('DROP TRIGGER test_disk_full')
    }

    expect(await allBlocks()).toEqual([])
    expect(await needsApply('a')).toBe(1)
    expect(await needsApply('b')).toBe(1)
  })
})

describe('materializeStagingRows — no parent edge crosses workspaces', () => {
  beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
  afterEach(() => { vi.restoreAllMocks() })

  const drain = async (...rows: BlockData[]) => {
    for (const row of rows) await stageRow(row)
    return materializeStagingRows(
      env.db, { upserted: rows.map(row => row.id), removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )
  }
  const storedWorkspaces = async () => Object.fromEntries((await env.db.getAll<{ id: string; workspace_id: string }>(
    'SELECT id, workspace_id FROM blocks ORDER BY id',
  )).map(row => [row.id, row.workspace_id]))

  const parent = blockData({ id: 'parent', workspaceId: 'ws-1' })
  const child = blockData({ id: 'child', workspaceId: 'ws-2', parentId: 'parent' })
  const sibling = blockData({ id: 'sibling', workspaceId: 'ws-1', parentId: 'parent' })

  it('sets aside a child arriving under a stored parent of another workspace', async () => {
    await drain(parent)
    const out = await drain(child, sibling)
    expect(out.quarantined).toEqual(['child'])
    expect(out.applied).toEqual(['sibling'])
    expect(out.resolved).toEqual(['sibling'])
    expect(await needsApply('child')).toBe(1)
    expect(await storedWorkspaces()).toEqual({ parent: 'ws-1', sibling: 'ws-1' })
  })

  it.each([
    ['a live child', false],
    ['a tombstoned child', true],
  ])('sets aside a parent arriving over %s stored in another workspace', async (_, deleted) => {
    await drain({ ...child, deleted })
    const out = await drain(parent, blockData({ id: 'other', workspaceId: 'ws-1' }))
    expect(out.quarantined).toEqual(['parent'])
    expect(await storedWorkspaces()).toEqual({ child: 'ws-2', other: 'ws-1' })
  })

  it.each([
    ['parent first', [parent, child, sibling]],
    ['child first', [child, sibling, parent]],
  ])('sets aside the child when both arrive in one window, %s', async (_, rows) => {
    const out = await drain(...rows)
    expect(out.quarantined).toEqual(['child'])
    expect(await storedWorkspaces()).toEqual({ parent: 'ws-1', sibling: 'ws-1' })
  })

  it('leaves a stored block in its workspace, and judges its new children by that one', async () => {
    await drain(parent)
    const out = await drain(
      { ...parent, workspaceId: 'ws-2', content: 'replaced', updatedAt: parent.updatedAt + 1 }, child, sibling,
    )
    expect([...out.quarantined].sort()).toEqual(['child', 'parent'])
    expect(await storedWorkspaces()).toEqual({ parent: 'ws-1', sibling: 'ws-1' })
    expect(await env.db.get('SELECT content FROM blocks WHERE id = ?', ['parent'])).toEqual({ content: 'hello' })
  })

  // Per arrived row, inside the write lock: a scan here would be a scan of the
  // whole graph for every window of a first sync.
  it.each([
    ['parent', STORED_PARENT_ELSEWHERE_SQL], ['child', STORED_CHILD_ELSEWHERE_SQL],
  ])('looks the stored %s up by index', async (alias, sql) => {
    const plan = (await env.db.getAll<{ detail: string }>(`EXPLAIN QUERY PLAN ${sql}`, ['[]'])).map(row => row.detail)
    expect(plan.some(detail => detail.startsWith(`SEARCH ${alias} USING INDEX`))).toBe(true)
    expect(plan.filter(detail => detail.startsWith('SCAN'))
      .every(detail => /json_each|arrived/.test(detail)), plan.join(' | ')).toBe(true)
  })

  it('applies a same-workspace child before its parent, and the parent after it', async () => {
    expect((await drain(sibling)).applied).toEqual(['sibling'])
    expect((await drain(parent)).applied).toEqual(['parent'])
  })
})

describe('materializeStagingRows — a repeated list entry', () => {
  // The dev assertion refuses repeated references before the write under test.
  beforeEach(() => { setDevAssertionsEnabled(false) })
  afterEach(() => { setDevAssertionsEnabled(true) })

  const reference = { id: 'target', alias: 'T' }
  // The local row matters: only the upsert's UPDATE path runs the index
  // triggers under a conflict policy that ignores their own OR IGNORE.
  it.each([
    ['alias', { properties: { alias: ['a', 'a'] } }, 'SELECT alias AS entry FROM block_aliases', ['a']],
    ['type', { properties: { types: ['t', 't'] } }, 'SELECT type AS entry FROM block_types', ['t']],
    ['reference', { references: [reference, reference] }, 'SELECT target_id AS entry FROM block_references', ['target']],
  ])('indexes a repeated %s once and applies the window', async (_, overrides, indexSql, entries) => {
    const local = blockData({ updatedAt: 1 })
    await seedLocalBlock(local)
    const arriving = blockData({ ...overrides, updatedAt: 2 })
    await stageRow(arriving)

    const out = await materializeStagingRows(
      env.db, { upserted: ['b1'], removed: [] }, { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect((await env.db.getAll<{ entry: string }>(indexSql)).map(row => row.entry)).toEqual(entries)
    // The index drops the repeat; the stored list keeps it.
    const stored = await env.db.get<{ properties_json: string; references_json: string }>(
      'SELECT properties_json, references_json FROM blocks WHERE id = ?', ['b1'],
    )
    expect(stored).toEqual({
      properties_json: JSON.stringify(arriving.properties),
      references_json: JSON.stringify(arriving.references),
    })
  })
})

describe('materializeStagingRows — chunked staging reads', () => {
  it('materializes more ids than the IN-clause chunk size (no bound-parameter overflow)', async () => {
    const ids = Array.from({ length: 5 }, (_, i) => `c${i}`)
    for (const id of ids) await stageRow(blockData({ id, content: `v-${id}` }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ids, removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
      { readChunkSize: 2 }, // 5 ids → 3 chunks (2, 2, 1)
    )

    expect([...out.applied].sort()).toEqual(ids)
    const rows = await env.db.getAll<{ id: string }>('SELECT id FROM blocks ORDER BY id')
    expect(rows.map(r => r.id)).toEqual(ids)
  })
})

describe('materializeStagingRows — removed (stream-exit)', () => {
  it('hard-deletes the local row and cleans its derived indexes, with no echo', async () => {
    await seedLocalBlock(blockData({ content: 'goodbye', properties: { alias: ['Gone'] } }))
    // Trigger-maintained alias index exists for the seeded row.
    await env.db.execute(
      "INSERT OR IGNORE INTO block_aliases (block_id, workspace_id, alias, alias_lower) VALUES ('b1','ws-plain','Gone','gone')",
    )

    const out = await materializeStagingRows(
      env.db,
      { upserted: [], removed: ['b1'] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.deleted).toEqual(['b1'])
    expect(out.snapshots.get('b1')).toMatchObject({
      before: { id: 'b1', content: 'goodbye' },
      after: null,
    })
    expect(await allBlocks()).toEqual([])
    const aliases = await env.db.getAll('SELECT alias FROM block_aliases')
    expect(aliases).toEqual([])
    expect(await crudCount()).toBe(0)
  })

  it('does NOT delete when the staging row still exists (INSERT OR REPLACE artifact, not a stream-exit)', async () => {
    // INSERT OR REPLACE re-delivery enqueues delete-then-upsert; drained in seq
    // windows the delete can arrive alone. But the staging row is still present
    // (the replace re-inserted it), so this is not a removal — dropping the
    // local row would clobber an unsent local edit and the gated upsert wouldn't
    // restore it. A delete is honored only once the staging row is truly gone.
    await seedLocalBlock(blockData({ content: 'local edit', updatedAt: 500 }))
    await stageRow(blockData({ content: 'server snapshot', updatedAt: 999 })) // staging row present

    const out = await materializeStagingRows(
      env.db,
      { upserted: [], removed: ['b1'] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.deleted).toEqual([])
    expect((await allBlocks())[0]?.content).toBe('local edit')
  })
})

describe('materializeStagingRows — Phase-1/Phase-2 TOCTOU re-gate', () => {
  // The Phase-1 reads run outside the write tx, so the local row or the staged
  // row can change between them and the lock. These cover the race the second
  // phase exists to close — Phase 1 judges one state, something changes in the
  // window, and the in-tx re-gate decides on what is there NOW: a pending
  // upload wins, a local row that has become the staged one needs no write, and
  // a staged row replaced in the window is left for its own delivery. A
  // strictly newer local row that is NOT pending gets no protection here.

  it('skips a candidate when a local edit is queued for upload in the window', async () => {
    await seedLocalBlock(blockData({ content: 'local v1', updatedAt: 200 }))
    await stageRow(blockData({ content: 'server v2', updatedAt: 300 }))

    const out = await materializeStagingRows(
      racingDb(env.db, () => queuePendingUpload('b1')),
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual([])
    expect(out.skippedStale).toEqual(['b1'])
    expect(out.snapshots.has('b1')).toBe(false) // nothing written ⇒ nothing to invalidate
    expect((await allBlocks())[0]!.content).toBe('local v1')
  })

  it('leaves a candidate whose staged row was replaced in the window to that row\'s own delivery', async () => {
    // Replaced at the SAME stamp, so the stamp cannot tell the two versions
    // apart — the row is what identifies the version that was judged.
    await seedLocalBlock(blockData({ content: 'local v1', updatedAt: 200 }))
    await stageRow(blockData({ content: 'server v2', updatedAt: 300 }))
    const deps = { getMaterializability: constMat('copy'), getCek: noKey }

    const out = await materializeStagingRows(
      racingDb(env.db, () => stageRow(blockData({ content: 'server v3', updatedAt: 300 }))),
      { upserted: ['b1'], removed: [] },
      deps,
    )

    expect(out.applied).toEqual([])
    expect(out.snapshots.size).toBe(0)
    expect((await allBlocks())[0]!.content).toBe('local v1')
    expect(await needsApply('b1'), 'the replacement was never judged').toBe(1)

    const next = await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deps)
    expect(next.applied).toEqual(['b1'])
    expect((await allBlocks())[0]!.content).toBe('server v3')
  })

  it('does not write a version another drain superseded and resolved in the window', async () => {
    // Two drains over one database, as two tabs run. Once the other drain has
    // resolved the newer row, its flag is clear (and in the observer its queue
    // entry consumed), so nothing would undo an older write here (#1226).
    await seedLocalBlock(blockData({ content: 'edited', updatedAt: 300 }))
    await stageRow(blockData({ content: 'created', updatedAt: 200 }))
    const deps = { getMaterializability: constMat('copy'), getCek: noKey }

    await materializeStagingRows(
      racingDb(env.db, async () => {
        await stageRow(blockData({ content: 'edited', updatedAt: 300 }))
        await materializeStagingRows(env.db, { upserted: ['b1'], removed: [] }, deps)
      }),
      { upserted: ['b1'], removed: [] },
      deps,
    )

    expect((await allBlocks())[0]!.content).toBe('edited')
    expect(await needsApply('b1')).toBe(0)
  })

  it('does not record a judgment for a staged row replaced in the window', async () => {
    // Phase 1 finds the row already held and clears nothing yet; the
    // replacement arriving before the lock must keep its own flag.
    await seedLocalBlock(blockData({ updatedAt: 300 }))
    await stageRow(blockData({ updatedAt: 300 }))

    await materializeStagingRows(
      racingDb(env.db, () => stageRow(blockData({ content: 'changed', updatedAt: 300 }))),
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(await needsApply('b1')).toBe(1)
  })

  it('judges nothing at a rowid another staged row took over in the window', async () => {
    // Phase 2 re-reads staging by the rowids Phase 1 saw, and SQLite reuses a
    // rowid: a row inserted after the highest one is deleted takes its rowid.
    // A rowid is a place, not a version — only the row found there decides.
    const rowidOf = async (id: string) =>
      (await env.db.get<{r: number}>('SELECT rowid AS r FROM blocks_synced WHERE id = ?', [id])).r
    await stageRow(blockData({ id: 'b1', content: 'v1' }))
    const b1Rowid = await rowidOf('b1')

    const out = await materializeStagingRows(
      racingDb(env.db, async () => {
        await env.db.execute(`DELETE FROM blocks_synced WHERE id = 'b1'`)
        await stageRow(blockData({ id: 'b2', content: 'v1' }))
      }),
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(await rowidOf('b2'), 'precondition: b2 took b1\'s rowid').toBe(b1Rowid)
    expect(out.applied).toEqual([])
    expect(out.resolved).toEqual([])
    expect(await allBlocks()).toEqual([])
    expect(await needsApply('b2'), 'b2 was never judged').toBe(1)
  })

  it('writes nothing when a racing write makes the local row the staged one in the window', async () => {
    await seedLocalBlock(blockData({ content: 'local v1', updatedAt: 200 }))
    await stageRow(blockData({ content: 'server v2', updatedAt: 300 }))

    const out = await materializeStagingRows(
      racingDb(env.db, async () => {
        await env.db.execute(
          'UPDATE blocks SET content = ?, updated_at = ? WHERE id = ?', ['server v2', 300, 'b1'],
        )
      }),
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    // Phase 1 saw a different row (applyable). The window made the local row
    // identical to staging, so the re-gate writes nothing — Phase 2 judges the
    // row it would overwrite, not the stale Phase-1 read.
    expect(out.applied).toEqual([])
    expect(out.skippedStale).toEqual(['b1'])
    expect(out.snapshots.size).toBe(0)
  })
})

describe('materializeStagingRows — soft-delete (tombstone) materialization', () => {
  const deletedFlag = (id: string) =>
    env.db.getAll<{ deleted: number }>('SELECT deleted FROM blocks WHERE id = ?', [id])

  it('materializes a deleted=true snapshot as a soft-deleted row, not a hard delete', async () => {
    // A tombstone arrives as an UPSERT (still in the synced set, just flagged
    // deleted) — distinct from the `removed` stream-exit path. It must land in
    // `blocks` as deleted=1 so it can still sync / LWW-merge, not vanish.
    await stageRow(blockData({ content: 'tombstone', deleted: true }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect(out.deleted).toEqual([]) // not the hard-delete path
    expect(await deletedFlag('b1')).toEqual([{ deleted: 1 }])
    expect(out.snapshots.get('b1')).toMatchObject({
      before: null,
      after: { id: 'b1', deleted: true },
    })
  })

  it('soft-deletes a previously-live local row when a newer tombstone arrives', async () => {
    await seedLocalBlock(blockData({ content: 'alive', updatedAt: 100 }))
    await stageRow(blockData({ content: 'alive', deleted: true, updatedAt: 200 }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
    expect(out.deleted).toEqual([])
    expect(await deletedFlag('b1')).toEqual([{ deleted: 1 }])
    expect(out.snapshots.get('b1')).toMatchObject({
      before: { deleted: false },
      after: { deleted: true },
    })
  })
})

describe('materializeStagingRows — dev assertion: arrived references_json must be canonical (issue #404 item 2)', () => {
  // `setDevAssertionsEnabled(true)` in src/test/setup.ts keeps L2 assertions on
  // for the whole suite, so this exercises the real production gate rather
  // than flipping it locally.

  it('throws when the staged references array is not in canonical (sorted) order', async () => {
    await stageRow(blockData({
      references: [
        { id: 'b-target', alias: 'B' },
        { id: 'a-target', alias: 'A' },
      ],
    }))

    await expect(materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )).rejects.toThrow(/not canonical/)
  })

  it('applies normally when the staged references array is already canonical', async () => {
    await stageRow(blockData({
      references: [
        { id: 'a-target', alias: 'A' },
        { id: 'b-target', alias: 'B' },
      ],
    }))

    const out = await materializeStagingRows(
      env.db,
      { upserted: ['b1'], removed: [] },
      { getMaterializability: constMat('copy'), getCek: noKey },
    )

    expect(out.applied).toEqual(['b1'])
  })
})

describe('materializeStagingRows — a delivery this device has since written over', () => {
  const staged = blockData({ content: 'staged first', updatedAt: 1700000000500 })
  const local = blockData({ content: 'written since', updatedAt: 1700000000100 })
  const ack = () => env.db.execute('DELETE FROM ps_crud')
  const pass = (db: PowerSyncDb = env.db) => materializeStagingRows(
    db, { upserted: ['b1'], removed: [] }, { getMaterializability: constMat('copy'), getCek: noKey })

  it('is skipped once the write is acknowledged, whatever the stamps, and stays flagged', async () => {
    await seedLocalBlock(local)
    await stageRow(staged)
    await queuePendingUpload('b1')
    await ack()

    const out = await pass()

    expect(out.skippedStale).toEqual(['b1'])
    expect((await allBlocks())[0]).toMatchObject({ content: 'written since' })
    expect(await needsApply('b1')).toBe(1)
  })

  it('is skipped when both the write and its ack land after Phase 1 read the row', async () => {
    await seedLocalBlock(local)
    await stageRow(staged)

    const out = await pass(racingDb(env.db, async () => { await queuePendingUpload('b1'); await ack() }))

    expect(out.skippedStale).toEqual(['b1'])
    expect((await allBlocks())[0]).toMatchObject({ content: 'written since' })
  })

  it('gives way to a newer delivery, though the old entry is still queued', async () => {
    await seedLocalBlock(local)
    await stageRow(staged)
    await queuePendingUpload('b1')
    await ack()
    await stageRow(blockData({ content: 'answer', updatedAt: 1700000000050 }))

    const out = await pass()

    expect(out.applied).toEqual(['b1'])
    expect(out.snapshots.get('b1')).toMatchObject({ answersLocalWrites: true, after: { content: 'answer' } })
  })

  it('does not vouch for a row re-read after its delivery was consumed', async () => {
    await seedLocalBlock(local)
    await stageRow(staged)
    await env.db.execute('DELETE FROM blocks_synced_changes')

    const out = await pass()

    expect(out.applied).toEqual(['b1'])
    expect(out.snapshots.get('b1')!.answersLocalWrites).toBe(false)
  })
})
