// @vitest-environment node
/**
 * A page a link created, taken away with its last link and brought back at the
 * same id, in a workspace that stores properties as blocks. Undo entries name
 * the page's own value rows, so the page must come back with those.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
let h: TestDb
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })

it('a renamed page keeps one name through undo and redo past its creation', async () => {
  await h.db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  const {repo} = createTestRepo({
    db: h.db, user: {id: 'user-1'}, appGenerators: true,
    extensions: [referencesDataExtension, aliasDataExtension],
  })
  repo.setActiveWorkspaceId(WS)
  const settle = async () => { await repo.awaitReprojections(); await repo.awaitProcessors() }
  await repo.tx(tx => tx.create({workspaceId: WS, parentId: null, orderKey: 'a0', content: 'see [[Bar]]'}),
    {scope: ChangeScope.BlockDefault})
  await settle()
  const page = (await h.db.get<{id: string}>("SELECT id FROM blocks WHERE content = 'Bar' AND parent_id IS NULL")).id
  const names = async () => JSON.parse((await h.db.get<{properties_json: string}>(
    'SELECT properties_json FROM blocks WHERE id = ?', [page])).properties_json).alias

  await repo.mutate.setContent({id: page, content: 'Barn'})
  await settle()
  expect(await names()).toEqual(['Barn'])
  for (const act of ['undo', 'undo'] as const) { expect(await repo[act]()).toBe(true); await settle() }
  expect((await h.db.get<{deleted: number}>('SELECT deleted FROM blocks WHERE id = ?', [page])).deleted).toBe(1)
  for (const act of ['redo', 'redo'] as const) { expect(await repo[act]()).toBe(true); await settle() }
  expect(await names()).toEqual(['Barn'])

  // The next rename starts from the names the page has.
  await repo.mutate.setContent({id: page, content: 'Barge'})
  await settle()
  expect(await names()).toEqual(['Barge'])
})
