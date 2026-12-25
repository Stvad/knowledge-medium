// @vitest-environment node
/**
 * Undo of a deletion that left a page the app made for a `[[link]]` empty and
 * unlinked, so that the cleanup removed the page too. The deleted blocks were
 * under it, and the undo entry does not hold the page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, ParentDeletedError, ProcessorRejection, type Tx } from '@/data/api'
import { parseBlockRow, type BlockRow } from '@/data/blockSchema'
import { propertyDefinitionBlockId } from '@/data/definitionSeeds'
import { deleteBlock } from '@/data/mutators'
import { aliasesProp } from '@/data/properties'
import type { Repo } from '@/data/repo'
import { aliasSeatSeed } from '@/data/targets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const JOURNAL = uuid(1)
const LINK = uuid(2)
const NOTE = uuid(3)

let h: TestDb
let repo: Repo
let bar: string
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })

const write = async (fn: (tx: Tx) => Promise<unknown>, skipUndo = false): Promise<void> => {
  await repo.tx(async tx => { await fn(tx) }, {scope: ChangeScope.BlockDefault, skipUndo})
  await repo.awaitProcessors()
}
const press = async (action: 'undo' | 'redo'): Promise<void> => {
  expect(await repo[action]()).toBe(true)
  await repo.awaitProcessors()
}
/** Every live block, as stored. */
const liveRows = async () => (await h.db.getAll<BlockRow>('SELECT * FROM blocks WHERE deleted = 0 ORDER BY id'))
  .map(parseBlockRow)
  .map(({id, parentId, orderKey, content, properties, references, referenceTargetId, isFieldForm}) =>
    ({id, parentId, orderKey, content, properties, references, referenceTargetId, isFieldForm}))
const isLive = async (id: string): Promise<boolean> => (await liveRows()).some(row => row.id === id)
const aliasesOfBar = async () => (await liveRows()).find(row => row.id === bar)?.properties.alias

const open = async (childBacked: boolean): Promise<void> => {
  await resetTestDb(h.db)
  await h.db.execute(
    `INSERT INTO workspaces
       (id, name, owner_user_id, create_time, update_time, encryption_mode, wk_canary, properties_migration)
     VALUES (?, 'test', 'user-1', 1, 1, 'none', NULL, ?)`, [WS, childBacked ? 'children' : null])
  repo = createTestRepo({
    db: h.db, user: {id: 'user-1'}, extensions: [referencesDataExtension, aliasDataExtension], appGenerators: true,
  }).repo
  repo.setActiveWorkspaceId(WS)
  await write(tx => tx.create({id: JOURNAL, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'journal'}))
  await write(tx => tx.create({id: LINK, workspaceId: WS, parentId: JOURNAL, orderKey: 'a0', content: 'see [[Bar]]'}))
  bar = (await liveRows()).find(row => row.content === 'Bar' && row.parentId === null)!.id
  await write(tx => tx.create({id: NOTE, workspaceId: WS, parentId: bar, orderKey: 'a0', content: 'a long note'}))
}

describe('undo of a deletion after which the cleanup removed the page it emptied', {timeout: 20_000}, () => {
  describe.each([
    ['property rows', true],
    ['property cells only', false],
  ])('%s', (_, childBacked) => {
    beforeEach(() => open(childBacked))

    const deleteLinkAndNote = async (): Promise<void> => {
      await write(async tx => { for (const id of [LINK, NOTE]) await tx.run(deleteBlock, {id}) })
      expect(await isLive(bar)).toBe(false)
    }

    it('brings the page back with the note under it, repeatedly', async () => {
      const before = await liveRows()
      await deleteLinkAndNote()
      const after = await liveRows()
      for (let round = 0; round < 2; round++) {
        await press('undo')
        expect(await liveRows()).toEqual(before)
        await press('redo')
        expect(await liveRows()).toEqual(after)
      }
    })

    it('brings it back for the line that names it, moved onto it', async () => {
      await write(tx => tx.run(deleteBlock, {id: NOTE}))
      await repo.mutate.move({id: LINK, parentId: bar, position: {kind: 'last'}})
      await repo.awaitProcessors()
      const before = await liveRows()
      await repo.mutate.delete({id: LINK})
      await repo.awaitProcessors()
      expect(await isLive(bar)).toBe(false)

      await press('undo')
      expect(await liveRows()).toEqual(before)
    })

    it('brings back the values it had last, so older steps still apply', async () => {
      const original = await liveRows()
      await repo.mutate.setContent({id: bar, content: 'Barn'})
      await repo.awaitProcessors()
      await repo.mutate.setContent({id: bar, content: 'Bar'})
      await write(tx => tx.update(LINK, {content: 'see [[Bar]]'}))
      expect(await aliasesOfBar()).toEqual(['Bar'])
      await deleteLinkAndNote()

      await press('undo')
      expect(await aliasesOfBar()).toEqual(['Bar'])
      while (repo.undoManager.depths(ChangeScope.BlockDefault).undo > 3) await press('undo')
      expect(await liveRows()).toEqual(original)
    })

    it('brings it back for an older step that renamed the page itself', async () => {
      await write(tx => tx.run(deleteBlock, {id: NOTE}), true)
      await repo.mutate.setContent({id: bar, content: 'Barn'})
      await repo.awaitProcessors()
      await write(tx => tx.update(LINK, {content: 'no link'}), true)
      const renamed = await liveRows()
      await repo.mutate.setContent({id: bar, content: 'Bar'})
      await repo.awaitProcessors()
      await write(tx => tx.update(LINK, {content: 'see [[Bar]]'}))
      // Undoing the link drops the page's only one.
      await press('undo')
      expect(await isLive(bar)).toBe(false)

      await press('undo')
      expect(await liveRows()).toEqual(renamed)
    })

    it('leaves a name the page no longer had, and a field row removed from it, deleted', async () => {
      await write(tx => tx.setProperty(bar, aliasesProp, ['Also Bar', 'Bar']), true)
      await write(tx => tx.setProperty(bar, aliasesProp, ['Bar']), true)
      if (!childBacked) {
        // Only a line of text here, as somebody may type and delete.
        const content = `::((${propertyDefinitionBlockId(WS, aliasesProp.seedKey)}))`
        await write(tx => tx.create({id: uuid(8), workspaceId: WS, parentId: bar, orderKey: 'a5', content}), true)
        await write(tx => tx.delete(uuid(8)), true)
      }
      const before = await liveRows()
      await deleteLinkAndNote()

      await press('undo')
      expect(await liveRows()).toEqual(before)
    })

    it.runIf(childBacked)('brings back the property rows the page had last', async () => {
      await write(tx => tx.unsetProperty(bar, aliasesProp), true)
      await h.db.writeTransaction(tx => tx.execute(
        "UPDATE blocks SET order_key = 'A', updated_at = 1 WHERE parent_id = ? AND deleted = 1", [bar]))
      await write(tx => tx.setProperty(bar, aliasesProp, ['Bar']), true)
      const before = await liveRows()
      await deleteLinkAndNote()

      await press('undo')
      expect(await liveRows()).toEqual(before)
    })

    it('leaves the property rows of a page that is still there alone', async () => {
      await repo.mutate.setContent({id: bar, content: 'Barn'})
      await repo.awaitProcessors()
      await repo.mutate.setContent({id: bar, content: 'Bar'})
      await repo.awaitProcessors()
      await write(tx => tx.setProperty(bar, aliasesProp, ['Also Bar', 'Bar']), true)
      await write(tx => tx.setProperty(bar, aliasesProp, ['Bar']), true)

      await press('undo')
      expect(await aliasesOfBar()).toEqual(['Barn'])
    })

    it('leaves the deletion in place when another page has taken the name', async () => {
      await deleteLinkAndNote()
      const {content, properties} = aliasSeatSeed('Bar')
      await write(tx => tx.create({id: uuid(9), workspaceId: WS, parentId: null, orderKey: 'a9', content, properties}), true)
      const kept = await liveRows()

      const refusal = await repo.undo().catch((err: unknown) => err)
      expect(refusal).toBeInstanceOf(ProcessorRejection)
      expect(refusal).toMatchObject({code: 'alias.collision'})
      expect(await liveRows()).toEqual(kept)
      expect(repo.undoManager.depths(ChangeScope.BlockDefault).undo).toBe(4)
    })

    it('does not bring back a page somebody deleted with something in it', async () => {
      await write(tx => tx.run(deleteBlock, {id: NOTE}))
      await write(tx => tx.setProperty(bar, aliasesProp, ['Bar', 'Also Bar']), true)
      await write(tx => tx.run(deleteBlock, {id: bar}), true)

      await expect(repo.undo()).rejects.toBeInstanceOf(ParentDeletedError)
      expect(await isLive(bar)).toBe(false)
    })

    it('does not bring back a page somebody created and deleted, empty as it was', async () => {
      const [page, line] = [uuid(6), uuid(7)]
      const {content, properties} = aliasSeatSeed('Baz')
      await write(tx => tx.create({id: page, workspaceId: WS, parentId: null, orderKey: 'a9', content, properties}), true)
      await write(tx => tx.create({id: line, workspaceId: WS, parentId: page, orderKey: 'a0', content: 'line'}), true)
      await write(tx => tx.run(deleteBlock, {id: line}))
      await write(tx => tx.run(deleteBlock, {id: page}), true)

      await expect(repo.undo()).rejects.toBeInstanceOf(ParentDeletedError)
      expect(await isLive(page)).toBe(false)
    })
  })

  /** The page's property rows changed hands since the entry deleted the page, so
   *  the cleanup took others than the entry holds. */
  describe('a step that itself deletes the page', () => {
    beforeEach(async () => {
      await open(true)
      await write(tx => tx.run(deleteBlock, {id: NOTE}), true)
      await repo.mutate.delete({id: bar})
      await repo.awaitProcessors()
    })
    const rowsUnderBar = () => h.db.getAll<{content: string}>(
      `SELECT v.content FROM blocks v JOIN blocks f ON f.id = v.parent_id
        WHERE f.parent_id = ? AND v.deleted = 0 ORDER BY v.content`, [bar])

    it('leaves nothing under the page when it is redone', async () => {
      await press('undo')
      await write(tx => tx.setProperty(bar, aliasesProp, ['Other']), true)
      await write(tx => tx.setProperty(bar, aliasesProp, ['Bar']), true)
      await write(tx => tx.update(LINK, {content: 'no link'}), true)
      expect(await isLive(bar)).toBe(false)

      await press('redo')
      expect(await isLive(bar)).toBe(false)
      expect(await rowsUnderBar()).toEqual([])
    })

    it('brings back one set of property rows when it is undone', async () => {
      await write(tx => tx.update(LINK, {content: 'see [[Bar]] again'}), true)
      expect(await isLive(bar)).toBe(true)
      await write(tx => tx.update(LINK, {content: 'no link'}), true)
      expect(await isLive(bar)).toBe(false)

      await press('undo')
      expect(await isLive(bar)).toBe(true)
      expect(await rowsUnderBar()).toEqual([{content: 'Bar'}, {content: 'page'}])
    })
  })
})
