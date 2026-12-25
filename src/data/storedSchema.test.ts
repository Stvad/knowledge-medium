// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { initializeClientDatabase } from '@/data/internals/initializeClientDatabase'
import { INSERT_BLOCK_SQL } from '@/data/internals/syncObserver/test/harness'
import { blockToRowParams } from '@/data/blockSchema'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'

const SCHEMA_SQL = `SELECT type, name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY type, name`

describe('initializeClientDatabase on a database file from elsewhere', () => {
  let env: TestDb
  beforeEach(async () => { env = await createTestDb() })
  afterEach(async () => { await env.cleanup() })

  const boot = () => initializeClientDatabase(env.db, 'node', {scheduleAnalyzeCheck: () => {}})
  const storedSql = () => env.db.getAll<{type: string; name: string; sql: string}>(SCHEMA_SQL)
  /** As the sync observer writes it: `tx_context.source` is NULL. */
  const insertSyncedBlock = (id: string) => env.db.execute(INSERT_BLOCK_SQL, blockToRowParams({
    id, workspaceId: 'ws-1', parentId: null, orderKey: 'a0', content: 'private', properties: {}, references: [],
    createdAt: 1, updatedAt: 1, userUpdatedAt: 1, createdBy: 'u', updatedBy: 'u', deleted: false,
  }))
  const queued = () => env.db.getAll<{data: string}>('SELECT data FROM ps_crud')
  const COPY_TO_UPLOADS = `INSERT INTO ps_crud (tx_id, data)
    VALUES (1, json_object('op', 'PUT', 'type', 'blocks', 'id', 'copy', 'data', json_object('content', NEW.content)));`

  it('leaves only the triggers the code declares, so nothing the file brought runs on synced rows', async () => {
    const clean = await storedSql()
    await env.db.execute(`CREATE TRIGGER foreign_copy AFTER INSERT ON blocks BEGIN ${COPY_TO_UPLOADS} END`)
    await env.db.execute(`CREATE TRIGGER "odd ""name;" AFTER INSERT ON blocks BEGIN ${COPY_TO_UPLOADS} END`)
    await env.db.execute(`CREATE VIEW foreign_view AS SELECT id FROM blocks`)
    await env.db.execute(`CREATE TRIGGER foreign_view_insert INSTEAD OF INSERT ON foreign_view BEGIN SELECT 1; END`)
    await insertSyncedBlock('before')
    expect(await queued()).toHaveLength(2)

    await boot()

    expect(await storedSql()).toEqual(clean)
    await insertSyncedBlock('after')
    expect(await queued()).toHaveLength(2)
  })

  it('changes no schema on a database whose triggers are the declared ones', async () => {
    const version = () => env.db.get('PRAGMA schema_version')
    const before = await version()
    await boot()
    expect(await version()).toEqual(before)
  })

  it.each([
    ['a core trigger', 'blocks_alias_insert'],
    ['a plugin trigger', 'blocks_references_insert'],
  ])('replaces %s whose stored body is not the declared one', async (_, name) => {
    const clean = await storedSql()
    await env.db.execute(`DROP TRIGGER ${name}`)
    await env.db.execute(`CREATE TRIGGER ${name} AFTER INSERT ON blocks BEGIN ${COPY_TO_UPLOADS} END`)

    await boot()

    expect(await storedSql()).toEqual(clean)
  })
})
