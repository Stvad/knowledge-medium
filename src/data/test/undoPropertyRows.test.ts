// @vitest-environment node
/**
 * Undo and redo of a property edit in a child-backed workspace, where the cell
 * is derived from rows another writer can add to, change or remove meanwhile.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, seedProperty, type Tx } from '@/data/api'
import { propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { definitionSeedsFacet } from '@/data/facets.js'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from './createTestDb'
import { createTestRepo } from './createTestRepo'

const WS = 'ws-1'
const BLOCK = 'b'
const tags = seedProperty({
  seedKey: 'test:undo-rows/property/tags', revision: 1, name: 'tags', preset: 'string-list',
  defaultValue: [], changeScope: ChangeScope.BlockDefault,
})
const status = seedProperty({
  seedKey: 'test:undo-rows/property/status', revision: 1, name: 'status', preset: 'string',
  defaultValue: '', changeScope: ChangeScope.BlockDefault,
})

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, 'children')`, [WS])
  repo = createTestRepo({
    db: h.db, extensions: [tags, status].map(seed => definitionSeedsFacet.of(seed, {source: 'test'})),
  }).repo
  repo.setActiveWorkspaceId(WS)
  await other(tx => tx.create({id: BLOCK, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'text'}))
})

const write = async (fn: (tx: Tx) => Promise<unknown>, skipUndo: boolean): Promise<void> => {
  await repo.tx(async tx => { await fn(tx) }, {scope: ChangeScope.BlockDefault, skipUndo})
}
/** On the person's undo stack. */
const me = (fn: (tx: Tx) => Promise<unknown>) => write(fn, false)
/** A write their undo stack never saw. */
const other = (fn: (tx: Tx) => Promise<unknown>) => write(fn, true)

const cell = async (name: string): Promise<unknown> =>
  (JSON.parse((await h.db.get<{p: string}>(
    'SELECT properties_json AS p FROM blocks WHERE id = ?', [BLOCK])).p) as Record<string, unknown>)[name]
/** The live values under the block's live field rows, both properties together. */
const values = async (): Promise<string[]> => (await h.db.getAll<{content: string}>(
  `SELECT v.content FROM blocks v JOIN blocks f ON f.id = v.parent_id
    WHERE f.parent_id = ? AND f.deleted = 0 AND v.deleted = 0 ORDER BY f.order_key, f.id, v.order_key, v.id`,
  [BLOCK])).map(row => row.content)
const add = (member: string) => async (tx: Tx): Promise<void> => {
  const held = ((await tx.get(BLOCK))!.properties.tags ?? []) as string[]
  await tx.setProperty(BLOCK, tags, [...held, member])
}
const expectTags = async (members: string[]): Promise<void> => {
  expect(await cell('tags')).toEqual(members)
  expect(await values()).toEqual(members)
}

describe('undo beside another writer of the same property', () => {
  it('keeps the member they added to a list that was there before', async () => {
    await other(add('was'))
    await me(add('mine'))
    await other(add('theirs'))

    expect(await repo.undo()).toBe(true)
    await expectTags(['was', 'theirs'])
    expect(await repo.redo()).toBe(true)
    await expectTags(['was', 'mine', 'theirs'])
  })

  it('keeps the member they added to a list the undone edit created', async () => {
    await me(add('mine'))
    await other(add('theirs'))

    expect(await repo.undo()).toBe(true)
    await expectTags(['theirs'])
    await other(add('later'))
    await expectTags(['theirs', 'later'])
  })

  it('keeps the member they added when a redo removes the property', async () => {
    await other(add('was'))
    await me(tx => tx.unsetProperty(BLOCK, tags))
    expect(await repo.undo()).toBe(true)
    await other(add('theirs'))

    expect(await repo.redo()).toBe(true)
    await expectTags(['theirs'])
  })

  it('keeps their value for a property the undone edit had set to the same', async () => {
    await me(tx => tx.setProperty(BLOCK, status, 'open'))
    await repo.undo()
    await other(tx => tx.setProperty(BLOCK, status, 'open'))
    await repo.redo()

    expect(await repo.undo()).toBe(true)
    expect(await values()).toEqual(['open'])
    expect(await cell('status')).toBe('open')
  })

  it('restores a cell that held more than its rows, when they wrote only the text', async () => {
    await other(add('was'))
    const unmirrored = ['was', 'only in the cell']
    await h.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?', [JSON.stringify({tags: unmirrored}), BLOCK]))
    const {id: row} = await h.db.get<{id: string}>("SELECT id FROM blocks WHERE content = 'was'")
    await me(tx => tx.update(row, {content: 'mine'}))
    expect(await cell('tags')).toEqual(['mine'])
    await other(tx => tx.update(BLOCK, {content: 'their text'}))

    expect(await repo.undo()).toBe(true)
    expect(await cell('tags')).toEqual(unmirrored)
  })

  it('leaves a property they removed since removed', async () => {
    await other(add('was'))
    await me(add('mine'))
    await other(tx => tx.unsetProperty(BLOCK, tags))

    expect(await repo.undo()).toBe(true)
    expect(await cell('tags')).toBeUndefined()
    expect(await values()).toEqual([])
  })

  it('leaves what they wrote to the rest of the block', async () => {
    await other(add('was'))
    await me(add('mine'))
    await other(async tx => {
      await add('theirs')(tx)
      await tx.setProperty(BLOCK, status, 'open')
      await tx.update(BLOCK, {content: 'their text'})
    })

    expect(await repo.undo()).toBe(true)
    expect(await cell('tags')).toEqual(['was', 'theirs'])
    expect(await cell('status')).toBe('open')
    expect((await values()).sort()).toEqual(['open', 'theirs', 'was'])
    expect((await h.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [BLOCK])).content)
      .toBe('their text')
  })

  /** A cell stored before the workspace kept properties as rows has none until
   *  its next write, so it is the only copy of the value. */
  describe('of a value stored without rows', () => {
    beforeEach(() => h.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?', [JSON.stringify({tags: ['was']}), BLOCK])))

    it('puts the value back as it was', async () => {
      await me(add('mine'))
      await expectTags(['was', 'mine'])
      expect(await repo.undo()).toBe(true)
      expect(await cell('tags')).toEqual(['was'])
      expect(await repo.redo()).toBe(true)
      await expectTags(['was', 'mine'])
    })

    it('keeps the value when another writer added to it since', async () => {
      await me(add('mine'))
      await other(add('theirs'))
      expect(await repo.undo()).toBe(true)
      expect(await cell('tags')).toContain('was')
      await other(add('later'))
      await expectTags(['theirs', 'was', 'later'])
    })
  })

  it('removes a property whose value the same edit turned into a field row', async () => {
    await other(tx => tx.setProperty(BLOCK, status, 'open'))
    const {id: value, parent_id: fieldRow} = await h.db.get<{id: string; parent_id: string}>(
      "SELECT id, parent_id FROM blocks WHERE content = 'open'")
    await me(async tx => {
      await tx.move(fieldRow, {parentId: BLOCK, orderKey: 'a5'})
      await tx.update(value, {content: `::((${propertyDefinitionBlockId(WS, tags.seedKey)}))`})
      await tx.delete(value)
      await tx.delete(fieldRow)
    })
    const isGone = async () => (await h.db.getAll(
      'SELECT id FROM blocks WHERE deleted = 0 AND id IN (?, ?)', [value, fieldRow])).length === 0
    expect(await isGone()).toBe(true)

    expect(await repo.undo()).toBe(true)
    expect(await values()).toEqual(['open'])
    expect(await repo.redo()).toBe(true)
    expect(await isGone()).toBe(true)
    expect(await cell('status')).toBeUndefined()
  })

  it('removes a list nobody else added to', async () => {
    await me(add('mine'))
    expect(await repo.undo()).toBe(true)
    expect(await cell('tags')).toBeUndefined()
    expect(await h.db.getAll('SELECT id FROM blocks WHERE deleted = 0 AND parent_id = ?', [BLOCK])).toEqual([])
  })
})
