// @vitest-environment node
/**
 * Undo and redo pressed again before the first press's post-commit processors
 * have run. A redo that puts a `[[link]]` back relies on one of them to make the
 * linked page again, and the next entry can hold that page.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { ChangeScope, definePostCommitProcessor } from '@/data/api'
import { postCommitProcessorsFacet } from '@/data/facets'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { referencesDataExtension } from '../dataExtension.ts'

const WS = 'ws-1'
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const NOTE = uuid(1)
const DONOR = uuid(2)

let h: TestDb
let repo: Repo
/** Awaited by a processor that otherwise does nothing; settled unless a test
 *  holds it. */
let stuck: Promise<void> = Promise.resolve()
beforeAll(async () => { h = await createTestDb() })
afterAll(async () => { await h.cleanup() })
beforeEach(async () => {
  await resetTestDb(h.db)
  stuck = Promise.resolve()
  repo = createTestRepo({
    db: h.db, user: {id: 'user-1'}, extensions: [
      referencesDataExtension, aliasDataExtension,
      postCommitProcessorsFacet.of(definePostCommitProcessor({
        name: 'test.stuck', watches: {kind: 'field', table: 'blocks', fields: ['content']}, apply: () => stuck,
      }), {source: 'test'}),
    ],
  }).repo
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    await tx.create({id: NOTE, workspaceId: WS, parentId: null, orderKey: 'a0', content: 'note'})
    await tx.create({id: DONOR, workspaceId: WS, parentId: null, orderKey: 'a1', content: 'their words'})
  }, {scope: ChangeScope.BlockDefault, skipUndo: true})
  await repo.awaitProcessors()
})

const settled = async (write: Promise<unknown>): Promise<void> => {
  await write
  await repo.awaitProcessors()
}
const pageNamed = async (name: string): Promise<string> =>
  (await h.db.get<{id: string}>(`SELECT id FROM blocks WHERE content = ? AND deleted = 0 AND parent_id IS NULL`, [name])).id
const live = () => h.db.getAll<{id: string; content: string}>(
  'SELECT id, content FROM blocks WHERE deleted = 0 ORDER BY id')
const textOfNote = async (): Promise<string | undefined> =>
  (await live()).find(row => row.id === NOTE)?.content
const undoAll = async (): Promise<number> => {
  let presses = 0
  while (await repo.undo()) { presses++; await repo.awaitProcessors() }
  return presses
}

describe('redo pressed again before the first press has settled', {timeout: 20_000}, () => {
  it.each<[string, (page: string) => Promise<unknown>]>([
    ['renamed the page', page => repo.mutate.setContent({id: page, content: 'Renamed'})],
    ['merged a block into the page', page => repo.mutate.merge({intoId: page, fromId: DONOR})],
    ['deleted the page', page => repo.mutate.delete({id: page})],
  ])('ends where slow presses do when the next edit %s', async (_case, edit) => {
    await settled(repo.mutate.setContent({id: NOTE, content: 'first'}))
    await settled(repo.mutate.setContent({id: NOTE, content: 'see [[Alpha]]'}))
    await settled(edit(await pageNamed('Alpha')))
    const end = await live()

    const pressings: Array<() => Promise<boolean[]>> = [
      async () => [await repo.redo(), await repo.redo(), await repo.redo()],
      () => Promise.all([repo.redo(), repo.redo(), repo.redo()]),
      async () => [...await Promise.all([repo.redo(), repo.redo()]), await repo.redo()],
    ]
    for (const press of pressings) {
      expect(await undoAll()).toBe(3)
      expect(await live()).toHaveLength(2)
      expect(await press()).toEqual([true, true, true])
      await repo.awaitProcessors()
      expect(await live()).toEqual(end)
    }
  })

  // Its limit is what fails it if a press waits longer than the first one's
  // processors take (tens of milliseconds).
  it('goes through a run of quick presses without delay', async () => {
    const texts = Array.from({length: 8}, (_, i) => `text ${i}`)
    for (const content of texts) await settled(repo.mutate.setContent({id: NOTE, content}))
    for (let i = 0; i < texts.length; i++) expect(await repo.undo()).toBe(true)
    expect(await textOfNote()).toBe('note')
    for (let i = 0; i < texts.length; i++) expect(await repo.redo()).toBe(true)
    expect(await textOfNote()).toBe(texts.at(-1))
  }, 12_000)

  it('is ahead of an edit made after it once the first press has settled', async () => {
    await settled(repo.mutate.setContent({id: NOTE, content: 'one'}))
    await settled(repo.mutate.setContent({id: NOTE, content: 'two'}))
    await settled(repo.undo())
    await live()

    const [undone] = await Promise.all([repo.undo(), repo.mutate.setContent({id: NOTE, content: 'typed'})])
    expect(undone).toBe(true)
    expect(await textOfNote()).toBe('typed')
    await undoAll()
    expect(await textOfNote()).toBe('note')
  })

  it('still replays when a processor of the first press never finishes', async () => {
    await settled(repo.mutate.setContent({id: NOTE, content: 'one'}))
    await settled(repo.mutate.setContent({id: NOTE, content: 'two'}))
    let release = (): void => {}
    stuck = new Promise(resolve => { release = resolve })
    try {
      expect(await repo.undo()).toBe(true)
      expect(await repo.undo()).toBe(true)
      expect(await textOfNote()).toBe('note')
    } finally {
      release()
    }
  })
})
