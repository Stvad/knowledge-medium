// @vitest-environment node
/**
 * What a UI-state write leaves behind beyond the rows themselves. Per-gesture
 * state (focus, selection, scroll) gets no change history (`row_events`);
 * layout state keeps it. Neither gets search-index entries for its property
 * rows. Document writes keep both.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, seedProperty } from '@/data/api'
import { materializePropertySeeds } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets'
import {
  editorSelection, exitEditModeForBlock, focusBlock, focusedBlockLocationProp, isEditingProp, scrollTopProp,
  selectionStateProp, storeEditorSelectionIfFocused, topLevelBlockIdProp,
} from '@/data/properties'
import { commitSelectionRange } from '@/utils/selection'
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
  await materializePropertySeeds(repo, WS, [focusedBlockLocationProp, isEditingProp, topLevelBlockIdProp, statusProp])
  await repo.tx(tx => tx.create({id: 'owner', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Plan the launch'}),
    {scope: ChangeScope.BlockDefault})
  await repo.awaitProcessors()
})

/** The owner's field row for `name` and that row's value children. */
const propertyRows = async (name: string): Promise<string[]> => {
  const rows = await h.db.getAll<{id: string}>(`
    WITH field AS (
      SELECT f.id FROM blocks f JOIN blocks def ON def.id = f.reference_target_id
       WHERE f.parent_id = 'owner' AND f.is_field_form = 1 AND def.content = ?
    )
    SELECT id FROM field
    UNION ALL
    SELECT v.id FROM blocks v JOIN field ON v.parent_id = field.id`, [name])
  return rows.map(row => row.id)
}

const indexed = async (ids: readonly string[]): Promise<string[]> =>
  (await h.db.getAll<{block_id: string}>(
    `SELECT block_id FROM blocks_fts WHERE block_id IN (SELECT value FROM json_each(?))`, [JSON.stringify(ids)]))
    .map(row => row.block_id)

const rowEventCount = async (): Promise<number> =>
  (await h.db.get<{n: number}>('SELECT count(*) AS n FROM row_events')).n

describe('a per-gesture UI-state write', () => {
  it('a focus move writes no row_events and indexes none of its property rows', async () => {
    const before = await rowEventCount()
    await focusBlock(repo.block('owner'), 'owner')
    await focusBlock(repo.block('owner'), 'owner', {edit: true, renderScopeId: 'r2'})
    await repo.awaitProcessors()
    const rows = await propertyRows(focusedBlockLocationProp.name)
    expect(rows).toHaveLength(2)
    expect(await rowEventCount()).toBe(before)
    expect(await indexed(rows)).toEqual([])
  })

  it('editor selection, edit-mode exit and block selection write no row_events', async () => {
    await focusBlock(repo.block('owner'), 'owner', {edit: true, renderScopeId: 'r2'})
    const before = await rowEventCount()
    await storeEditorSelectionIfFocused(repo.block('owner'), {blockId: 'owner', start: 3}, 'r2')
    await exitEditModeForBlock(repo.block('owner'), 'owner', 'r2')
    await commitSelectionRange({
      uiStateBlock: repo.block('owner'), anchorBlockId: 'owner',
      targetLocation: {blockId: 'owner', renderScopeId: 'r2'}, selectedBlockIds: ['owner'],
    })
    await repo.awaitProcessors()
    const ui = repo.block('owner')
    expect(ui.peekProperty(editorSelection)).toMatchObject({blockId: 'owner', start: 3})
    expect(ui.peekProperty(isEditingProp)).toBe(false)
    expect(ui.peekProperty(selectionStateProp)).toMatchObject({selectedBlockIds: ['owner']})
    expect(await rowEventCount()).toBe(before)
  })

  it('a block.set of one, by value or updater, writes no row_events', async () => {
    const before = await rowEventCount()
    await repo.block('owner').set(scrollTopProp, 120)
    await repo.block('owner').set(scrollTopProp, current => (current ?? 0) + 1)
    await repo.awaitProcessors()
    expect(repo.block('owner').peekProperty(scrollTopProp)).toBe(121)
    expect(await rowEventCount()).toBe(before)
  })

  // A graph seeded before the property declared UiEphemeral keeps 'local-ui'
  // on its definition: seeds are never repaired.
  it('a focus move behaves the same against a definition stored as UiState', async () => {
    await h.db.writeTransaction(tx => tx.execute(
      `UPDATE blocks SET properties_json = json_set(properties_json, '$."property-schema:change-scope"', ?)
        WHERE json_extract(properties_json, '$."property-schema:change-scope"') = ?`,
      [ChangeScope.UiState, ChangeScope.UiEphemeral]))
    const before = await rowEventCount()
    await focusBlock(repo.block('owner'), 'owner')
    await focusBlock(repo.block('owner'), 'owner', {edit: true, renderScopeId: 'r2'})
    await repo.awaitProcessors()
    const rows = await propertyRows(focusedBlockLocationProp.name)
    expect(rows).toHaveLength(2)
    expect(await rowEventCount()).toBe(before)
    expect(await indexed(rows)).toEqual([])
  })
})

describe('a layout UI-state write', () => {
  it('is journaled, and its property rows stay out of the index', async () => {
    const before = await rowEventCount()
    await repo.block('owner').set(topLevelBlockIdProp, 'page-1')
    await repo.awaitProcessors()
    expect(await rowEventCount()).toBeGreaterThan(before)
    const rows = await propertyRows(topLevelBlockIdProp.name)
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
