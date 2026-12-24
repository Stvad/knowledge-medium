// @vitest-environment node
/**
 * Undo of a deletion after the references pipeline gave the deleted page's
 * name to a new, empty page. The live block's text changes in the deletion
 * (the quoted block is inlined), so its `[[Foo]]` is resolved again and finds
 * no owner.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, type Tx } from '@/data/api'
import { parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { aliasesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { aliasSeatSeed } from '@/data/targets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { deleteBlocksThroughUi } from '@/utils/deleteBlockThroughUi'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const PAGE = uuid(1)
const FOO = uuid(2)
const QUOTED = uuid(3)
const THIRD = uuid(4)
const LIVE = uuid(5)
const OTHER = uuid(6)
/** Live blocks that link to the page and that the deletion leaves as they are. */
const MENTIONS = {[uuid(7)]: 'also [[Foo]]', [uuid(8)]: '[[Foo]]'}
const LIVE_TEXT = `See [[Foo]] and ((${QUOTED}))`

let h: TestDb
let repo: Repo
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })

const openRepo = (): Repo => {
  const opened = createTestRepo({
    db: h.db, user: {id: 'user-1'}, extensions: [referencesDataExtension, aliasDataExtension], appGenerators: true,
  }).repo
  opened.setActiveWorkspaceId(WS)
  return opened
}
/** Without `by`, a write of the user's own, which joins the undo history. */
const write = async (fn: (tx: Tx) => Promise<unknown>, by = repo): Promise<void> => {
  await by.tx(async tx => { await fn(tx) }, {scope: ChangeScope.BlockDefault})
  await by.awaitProcessors()
}

const open = async (childBacked: boolean): Promise<void> => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, ?)`, [WS, childBacked ? 'children' : null])
  repo = openRepo()
  const texts = {[FOO]: 'Foo', [QUOTED]: 'a quoted note', [THIRD]: 'a third note', [OTHER]: 'another live note'}
  await write(async tx => {
    await tx.create({id: PAGE, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
    for (const [n, [id, content]] of Object.entries(texts).entries()) {
      await tx.create({id, workspaceId: WS, parentId: PAGE, orderKey: `a${n}`, content})
    }
    await tx.setProperty(FOO, aliasesProp, ['Foo'])
  })
  await write(async tx => {
    for (const [n, [id, content]] of Object.entries({[LIVE]: LIVE_TEXT, ...MENTIONS}).entries()) {
      await tx.create({id, workspaceId: WS, parentId: PAGE, orderKey: `b${n}`, content})
    }
  })
  repo.undoManager.clear()
}

/** Every live block, as stored. */
const liveRows = async () => (await h.db.getAll<BlockRow>('SELECT * FROM blocks WHERE deleted = 0 ORDER BY id'))
  .map(parseBlockRow)
  .map(({id, parentId, orderKey, content, properties, references, referenceTargetId, isFieldForm}) =>
    ({id, parentId, orderKey, content, properties, references, referenceTargetId, isFieldForm}))
/** The page the references pipeline created for `[[Foo]]`. */
const newFoo = async (): Promise<string> => {
  const found = (await liveRows()).filter(row => row.content === 'Foo' && row.parentId === null)
  expect(found).toHaveLength(1)
  expect(found[0].id).not.toBe(FOO)
  return found[0].id
}
const depths = () => repo.undoManager.depths(ChangeScope.BlockDefault)
const live = async (id: string) => (await liveRows()).find(row => row.id === id)
const holders = async (alias: string): Promise<string[]> =>
  (await h.db.getAll<{block_id: string}>(
    'SELECT block_id FROM block_aliases WHERE workspace_id = ? AND alias = ? ORDER BY block_id', [WS, alias],
  )).map(row => row.block_id)

const deleteSelection = async (ids: readonly string[]): Promise<void> => {
  expect(await deleteBlocksThroughUi(ids.map(id => repo.block(id)))).toBe(true)
  await repo.awaitProcessors()
}
const undo = async (): Promise<void> => {
  expect(await repo.undo()).toBe(true)
  await repo.awaitProcessors()
}

describe('undo of deleting a page that a rewritten block links to', {timeout: 20_000}, () => {
  describe.each([
    ['property rows', true],
    ['property cells only', false],
  ])('%s', (_, childBacked) => {
    beforeEach(() => open(childBacked))

    it.each([
      ['page first', [FOO, QUOTED, THIRD]],
      ['quoted block first', [QUOTED, FOO, THIRD]],
    ])('restores every block, repeatedly (%s)', async (_order, selection) => {
      const before = await liveRows()
      await deleteSelection(selection)
      const id = await newFoo()
      // The new page's own value rows are minted afresh each time.
      const page = (await liveRows()).filter(row => [PAGE, LIVE, OTHER, id].includes(row.id))
      expect(page).toHaveLength(4)

      await undo()
      expect(await liveRows()).toEqual(before)

      expect(await repo.redo()).toBe(true)
      await repo.awaitProcessors()
      expect(await liveRows()).toEqual(expect.arrayContaining(page))
      await newFoo()

      await undo()
      expect(await liveRows()).toEqual(before)
    })

    it('restores every block after the new page was edited and the edit undone', async () => {
      const before = await liveRows()
      await deleteSelection([FOO, QUOTED, THIRD])
      const id = await newFoo()
      await write(tx => tx.create({workspaceId: WS, parentId: id, orderKey: 'a0', content: 'a note under it'}))

      await undo()
      await undo()
      expect(await liveRows()).toEqual(before)
    })

    it.each<[string, (tx: Tx, id: string) => Promise<unknown>]>([
      ['has a block under it', (tx, id) =>
        tx.create({workspaceId: WS, parentId: id, orderKey: 'a0', content: 'a note under it'})],
      ['has another name', (tx, id) => tx.setProperty(id, aliasesProp, ['Foo', 'Also Foo'])],
      ['is linked from another block', (tx, id) => tx.update(OTHER, {content: `see ((${id}))`})],
    ])('keeps the new page, and restores the deleted one without the name, when it %s', async (_case, touch) => {
      const before = await liveRows()
      await write(tx => tx.update(THIRD, {content: 'an older edit'}))
      await deleteSelection([FOO, QUOTED, THIRD])
      const id = await newFoo()
      const elsewhere = openRepo()
      await write(tx => touch(tx, id), elsewhere)

      await undo()
      expect(await newFoo()).toBe(id)
      expect(await holders('Foo')).toEqual([id])
      expect(await live(FOO)).toMatchObject({parentId: PAGE, content: 'Foo'})
      expect(await live(QUOTED)).toEqual(before.find(row => row.id === QUOTED))
      expect(await live(THIRD)).toMatchObject({content: 'an older edit'})
      expect(depths()).toEqual({undo: 1, redo: 1})

      // The history below it is not blocked.
      await undo()
      expect(await live(THIRD)).toEqual(before.find(row => row.id === THIRD))
    })

    it('keeps an empty page of that name that somebody else created', async () => {
      await deleteSelection([FOO])
      const elsewhere = openRepo()
      const theirs = uuid(9)
      await write(async tx => {
        const {content, properties} = aliasSeatSeed('Foo')
        await tx.create({id: theirs, workspaceId: WS, parentId: null, orderKey: 'a1', content, properties})
      }, elsewhere)

      await undo()
      expect(await newFoo()).toBe(theirs)
      expect(await holders('Foo')).toEqual([theirs])
      expect(await live(FOO)).toMatchObject({parentId: PAGE, content: 'Foo'})
    })
  })

  it('keeps the new page when a synced row sits beside its generated value', async () => {
    await open(true)
    await deleteSelection([FOO, QUOTED, THIRD])
    const id = await newFoo()
    const field = (await liveRows()).find(row => row.parentId === id)!
    // Raw, as sync applies it: the page's own cell does not show it yet.
    await h.db.writeTransaction(tx => tx.execute(
      `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
         created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
       VALUES (?, ?, ?, 'z', 'a synced note', '{}', '[]', 1, 1, 1, 'user-1', 'user-1', 0)`,
      [uuid(9), WS, field.id]))

    await undo()
    expect(await newFoo()).toBe(id)
    expect(await holders('Foo')).toEqual([id])
    expect(await live(FOO)).toMatchObject({parentId: PAGE, content: 'Foo'})
  })
})
