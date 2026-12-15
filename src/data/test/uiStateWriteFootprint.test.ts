// @vitest-environment node
/**
 * What a UI-state write leaves behind beyond the rows themselves: no change
 * history (`row_events`) and no search-index entries for its property rows.
 * Document writes keep both.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { materializePropertySeeds } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets'
import { focusedBlockLocationProp } from '@/data/properties'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'

const WS = 'ws-ui-state-footprint'

const statusProp = seedProperty({
  seedKey: 'test:footprint/property/status',
  revision: 1,
  name: 'status',
  preset: 'string',
  defaultValue: '',
  changeScope: ChangeScope.BlockDefault,
})

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'Test', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  repo = createTestRepo({db: h.db, user: {id: 'user-1'}, extensions: [definitionSeedsFacet.of(statusProp)]}).repo
  repo.setActiveWorkspaceId(WS)
  await materializePropertySeeds(repo, WS, [focusedBlockLocationProp, statusProp])
  await repo.tx(tx => tx.create({id: 'owner', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Plan the launch'}),
    {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
})

/** The owner's field row for `name` and that row's value children. */
const propertyRows = async (name: string): Promise<string[]> => {
  const rows = await h.db.getAll<{id: string}>(`
    SELECT f.id FROM blocks f JOIN blocks def ON def.id = f.reference_target_id
     WHERE f.parent_id = 'owner' AND f.is_field_form = 1 AND def.content = ?
    UNION ALL
    SELECT v.id FROM blocks v JOIN blocks f ON f.id = v.parent_id JOIN blocks def ON def.id = f.reference_target_id
     WHERE f.parent_id = 'owner' AND f.is_field_form = 1 AND def.content = ?`, [name, name])
  return rows.map(row => row.id)
}

const indexed = async (ids: readonly string[]): Promise<string[]> =>
  (await h.db.getAll<{block_id: string}>(
    `SELECT block_id FROM blocks_fts WHERE block_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]))
    .map(row => row.block_id)

const rowEventCount = async (): Promise<number> =>
  (await h.db.get<{n: number}>('SELECT count(*) AS n FROM row_events')).n

describe('a UiState write', () => {
  it('writes no row_events', async () => {
    const before = await rowEventCount()
    await repo.tx(tx => tx.setProperty('owner', focusedBlockLocationProp, {blockId: 'b9', renderScopeId: 'r1'}),
      {scope: ChangeScope.UiState})
    await repo.tx(tx => tx.setProperty('owner', focusedBlockLocationProp, {blockId: 'b8', renderScopeId: 'r1'}),
      {scope: ChangeScope.UiState})
    await repo.awaitProcessors()
    expect(await propertyRows(focusedBlockLocationProp.name)).toHaveLength(2)
    expect(await rowEventCount()).toBe(before)
  })

  it('leaves its property rows out of the search index', async () => {
    await repo.tx(tx => tx.setProperty('owner', focusedBlockLocationProp, {blockId: 'b9', renderScopeId: 'r1'}),
      {scope: ChangeScope.UiState})
    await repo.tx(tx => tx.setProperty('owner', focusedBlockLocationProp, {blockId: 'b8', renderScopeId: 'r1'}),
      {scope: ChangeScope.UiState})
    await repo.awaitProcessors()
    const rows = await propertyRows(focusedBlockLocationProp.name)
    expect(rows).toHaveLength(2)
    expect(await indexed(rows)).toEqual([])
  })
})

describe('a BlockDefault property write', () => {
  it('is journaled and its value is searchable', async () => {
    const before = await rowEventCount()
    await repo.tx(tx => tx.setProperty('owner', statusProp, 'in progress'), {scope: ChangeScope.BlockDefault})
    await repo.awaitProcessors()
    expect(await rowEventCount()).toBeGreaterThan(before)
    const [, value] = await propertyRows(statusProp.name)
    expect(await indexed([value])).toEqual([value])
  })
})
