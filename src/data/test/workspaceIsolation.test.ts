// @vitest-environment node
/**
 * A server that re-sends a sealed row unchanged but for its clear columns must
 * not get its text back through a plaintext workspace.
 */
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { aliasesProp } from '@/data/properties'
import { BLOCKS_SYNCED_RAW_TABLE, BLOCK_STORAGE_COLUMNS } from '@/data/blockSchema'
import { readWorkspaceEncryptionMode } from '@/data/workspaceSchema'
import { __prepareBlockUploadForTest as prepareUpload } from '@/services/powersync'
import { getWorkspaceKeyStore } from '@/sync/keys/keyStore'
import { setModePin } from '@/sync/keys/modePin'
import { createSyncResolver } from '@/sync/keys/resolver'
import { createTestDb, resetTestDb, type TestDb } from './createTestDb'
import { createTestRepo } from './createTestRepo'
import { seedWorkspaceRow, storeWorkspaceKey, stubLocalStorage } from './e2eeFixtures'

const USER = 'user-1'
const SEALED = 'ws-sealed'
const PLAIN = 'ws-plain'
const SECRET = 'sealed text'

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => {
  await shared.cleanup()
  vi.unstubAllGlobals()
})
beforeEach(async () => {
  await resetTestDb(shared.db)
  stubLocalStorage()
  vi.spyOn(console, 'warn').mockImplementation(() => {})
})

it('never uploads sealed text the server re-parented under a plaintext property', async () => {
  const { db } = shared
  await seedWorkspaceRow(db, SEALED, USER, 'e2ee')
  await seedWorkspaceRow(db, PLAIN, USER, 'none')
  await db.execute(`UPDATE workspaces SET properties_migration = 'children'`)
  setModePin(USER, SEALED, 'e2ee')
  setModePin(USER, PLAIN, 'plaintext')
  await storeWorkspaceKey(USER, SEALED)
  const resolver = createSyncResolver(() => USER, getWorkspaceKeyStore(), id => readWorkspaceEncryptionMode(db, id))
  const { repo } = createTestRepo({
    db, user: { id: USER }, startSyncObserver: true,
    syncObserverDeps: { getMaterializability: resolver.getMaterializability, getCek: resolver.getCek },
  })
  const upload = async () => {
    const ops: Array<{ id: string; payload: Record<string, unknown> }> = []
    for (let next = await db.getNextCrudTransaction(); next; next = await db.getNextCrudTransaction()) {
      ops.push(...await prepareUpload(next.crud, resolver.getUploadMode, resolver.getCek) as typeof ops)
      await next.complete()
    }
    return ops
  }

  repo.setActiveWorkspaceId(SEALED)
  await repo.tx(tx => tx.create({
    id: 'secret', workspaceId: SEALED, parentId: null, orderKey: 'a0', content: SECRET,
  }), { scope: ChangeScope.BlockDefault })
  await repo.awaitProcessors()
  const sealed = (await upload()).find(op => op.id === 'secret')!.payload
  expect(JSON.stringify(sealed)).not.toContain(SECRET)

  repo.setActiveWorkspaceId(PLAIN)
  await repo.tx(async tx => {
    await tx.create({ id: 'page', workspaceId: PLAIN, parentId: null, orderKey: 'a0', content: 'Page' })
    await tx.setProperty('page', aliasesProp, ['Page'])
  }, { scope: ChangeScope.BlockDefault })
  await repo.awaitProcessors()
  await upload()
  const field = await db.get<{ id: string }>('SELECT id FROM blocks WHERE parent_id = ?', ['page'])

  const later = Number(sealed.updated_at) + 1_000_000
  const resent: Record<string, unknown> = {
    ...sealed, id: 'secret', parent_id: field.id, order_key: 'zz', deleted: 0, updated_at: later, user_updated_at: later,
  }
  await db.execute(BLOCKS_SYNCED_RAW_TABLE.put.sql, BLOCK_STORAGE_COLUMNS.map(column => resent[column.name]))
  await repo.flushSyncObserver()
  expect(await db.getAll('SELECT id FROM blocks_synced_changes')).toEqual([])

  await repo.tx(tx => tx.setProperty('page', aliasesProp, ['Page', 'Other']), { scope: ChangeScope.BlockDefault })
  await repo.awaitProcessors()
  const sent = await upload()
  expect(sent.find(op => op.id === 'page')?.payload.properties_json).toContain('Other')
  expect(JSON.stringify(sent)).not.toContain(SECRET)
  // The sealed block itself is untouched where it belongs.
  expect(await db.get('SELECT parent_id, workspace_id, content FROM blocks WHERE id = ?', ['secret']))
    .toEqual({ parent_id: null, workspace_id: SEALED, content: SECRET })
  repo.stopSyncObserver()
}, 20_000)
