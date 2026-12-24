// @vitest-environment node
/**
 * Undo of a deletion after the references pipeline gave the deleted page's
 * name to a new, empty page. The live block's text changes in the deletion
 * (the quoted block is inlined), so its `[[Foo]]` is resolved again and finds
 * no owner.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, ProcessorRejection, type Tx } from '@/data/api'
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
const roots = async (): Promise<string[]> =>
  (await liveRows()).filter(row => row.parentId === null && row.id !== PAGE).map(row => row.content)
/** The page the references pipeline created for `[[Foo]]`. */
const newFoo = async (): Promise<string> => {
  const found = (await liveRows()).filter(row => row.content === 'Foo' && row.parentId === null)
  expect(found).toHaveLength(1)
  expect(found[0].id).not.toBe(FOO)
  return found[0].id
}
const depths = () => repo.undoManager.depths(ChangeScope.BlockDefault)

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
    ])('keeps the new page, and the undo history, when it %s', async (_case, touch) => {
      const before = await liveRows()
      await write(tx => tx.update(THIRD, {content: 'an older edit'}))
      await deleteSelection([FOO, QUOTED, THIRD])
      const id = await newFoo()
      const elsewhere = openRepo()
      await write(tx => touch(tx, id), elsewhere)
      const kept = await liveRows()

      const rejection = await repo.undo().catch((err: unknown) => err)
      expect(rejection).toBeInstanceOf(ProcessorRejection)
      expect(rejection).toMatchObject({code: 'alias.collision'})
      expect(await liveRows()).toEqual(kept)
      expect(depths()).toEqual({undo: 2, redo: 0})

      // Giving the name back is all the blocked undo needs.
      await write(async tx => {
        await tx.setProperty(id, aliasesProp, ['Renamed'])
        await tx.update(id, {content: 'Renamed'})
      }, elsewhere)
      await undo()
      await undo()
      const inEntry = before.filter(row => [FOO, QUOTED, THIRD, LIVE].includes(row.id))
      expect(await liveRows()).toEqual(expect.arrayContaining(inEntry))
      expect(await roots()).toEqual(['Renamed'])
    })

    it('keeps an empty page of that name that somebody else created', async () => {
      await deleteSelection([FOO])
      const elsewhere = openRepo()
      const theirs = uuid(9)
      await write(async tx => {
        const {content, properties} = aliasSeatSeed('Foo')
        await tx.create({id: theirs, workspaceId: WS, parentId: null, orderKey: 'a1', content, properties})
      }, elsewhere)

      await expect(repo.undo()).rejects.toMatchObject({
        code: 'alias.collision', meta: {collisionOrigin: 'undo', conflictingBlockId: theirs},
      })
      expect(await newFoo()).toBe(theirs)
    })
  })

  it('refuses to bring back two pages of one name, and names neither as in the way', async () => {
    await open(false)
    // Raw, as sync applies it: the rule of one page per name covers local writes only.
    await h.db.writeTransaction(tx => tx.execute(
      `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json, references_json,
         created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
       SELECT ?, workspace_id, NULL, 'z', content, properties_json, references_json,
         created_at, updated_at, user_updated_at, created_by, updated_by, 0 FROM blocks WHERE id = ?`,
      [uuid(9), FOO]))
    await deleteSelection([FOO, uuid(9)])

    await expect(repo.undo()).rejects.toMatchObject({
      code: 'alias.collision', meta: {collisionOrigin: 'undo', conflictingBlockId: null},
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

    await expect(repo.undo()).rejects.toMatchObject({code: 'alias.collision'})
    expect(await newFoo()).toBe(id)
  })
})

/** Somebody edits a note while the page it names is deleted: the edit alone
 *  gives the name to a new, empty page, and undoing the edit leaves the note
 *  linked to it. */
describe('undo past an edit to a note that names the deleted page', {timeout: 20_000}, () => {
  describe.each([
    ['property rows', true],
    ['property cells only', false],
  ])('%s', (_, childBacked) => {
    beforeEach(() => open(childBacked))

    const [INLINE, WHOLE] = Object.keys(MENTIONS)
    it.each([
      ['a link in a sentence', INLINE, 'also [[Foo]], edited'],
      ['a whole-line link', WHOLE, '[[Foo]] edited'],
    ])('restores the page and the links to it, repeatedly (%s)', async (_case, note, edited) => {
      const before = await liveRows()
      await write(tx => tx.update(OTHER, {content: 'an older edit'}))
      const older = await liveRows()
      await deleteSelection([FOO])
      await write(tx => tx.update(note, {content: edited}))
      const empty = await newFoo()

      for (let round = 0; round < 2; round++) {
        await undo()
        expect((await liveRows()).find(row => row.id === note)?.references).toEqual([{id: empty, alias: 'Foo'}])
        await undo()
        expect(await liveRows()).toEqual(older)
        expect(await repo.redo()).toBe(true)
        await repo.awaitProcessors()
        expect(await repo.redo()).toBe(true)
        await repo.awaitProcessors()
        expect(await newFoo()).toBe(empty)
      }
      await undo()
      await undo()
      await undo()
      expect(await liveRows()).toEqual(before)
    })

    it('hands over links written after the empty page was created', async () => {
      await deleteSelection([FOO])
      await write(tx => tx.update(INLINE, {content: 'also [[Foo]], edited'}))
      await newFoo()
      const elsewhere = openRepo()
      await write(async tx => {
        await tx.update(OTHER, {content: '[[Foo]]'})
        await tx.update(THIRD, {content: 'see [[Foo]] and [[Bar]]'})
      }, elsewhere)
      await undo()
      await undo()

      const rows = new Map((await liveRows()).map(row => [row.id, row]))
      expect(rows.get(OTHER)).toMatchObject({content: '[[Foo]]', referenceTargetId: FOO, references: [{id: FOO, alias: 'Foo'}]})
      expect(rows.get(THIRD)?.references.find(ref => ref.alias === 'Foo')?.id).toBe(FOO)
      expect(await roots()).toEqual(['Bar'])
    })

    it.each<[string, (id: string) => Promise<unknown>]>([
      ['a property', id => h.db.writeTransaction(tx => tx.execute(
        `UPDATE blocks SET references_json = ? WHERE id = ?`,
        [JSON.stringify([{id, alias: 'Foo', sourceField: 'about'}]), OTHER]))],
      // As a row whose references are still to be derived.
      ['a whole-line link by id', id => h.db.writeTransaction(tx => tx.execute(
        `UPDATE blocks SET content = ?, reference_target_id = ? WHERE id = ?`, [`((${id}))`, id, OTHER]))],
    ])('keeps the empty page when %s points at it as well', async (_case, link) => {
      await deleteSelection([FOO])
      await write(tx => tx.update(INLINE, {content: 'also [[Foo]], edited'}))
      const id = await newFoo()
      await link(id)
      const kept = await liveRows()

      await undo()
      await expect(repo.undo()).rejects.toMatchObject({code: 'alias.collision'})
      expect(await liveRows()).toEqual(kept.map(row => row.id === INLINE ? {...row, content: MENTIONS[INLINE]} : row))
    })

    it('hands over a whole-line link whose references are still to be derived', async () => {
      await deleteSelection([FOO])
      await write(tx => tx.update(INLINE, {content: 'also [[Foo]], edited'}))
      const id = await newFoo()
      await h.db.writeTransaction(tx => tx.execute(
        `UPDATE blocks SET content = '[[Foo]]', reference_target_id = ? WHERE id = ?`, [id, OTHER]))
      await undo()
      await undo()
      expect((await liveRows()).find(row => row.id === OTHER)?.referenceTargetId).toBe(FOO)
    })
  })
})
