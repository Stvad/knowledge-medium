// @vitest-environment happy-dom
/** A structural key pressed before an earlier key's write has landed either
 *  does what it would have done a moment later or does nothing: no text is
 *  lost, doubled or written from a copy that has gone stale. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { openOutline, type OpenOutline } from '@/components/test/outlineHarness'
import { CORE_BLOCK_SPLIT_EVENT, defineSameTxProcessor } from '@/data/api'
import { sameTxProcessorsFacet } from '@/data/facets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'

vi.mock('@/components/Login.tsx', () => ({useUser: () => ({id: 'user-1', name: 'Alice'})}))

let db: TestDb
let outline: OpenOutline
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => { await resetTestDb(db.db) })
afterEach(async () => { await outline.close() })

const contents = async () => (await outline.rows()).map(row => row.content)

it.each([0, 1, 2, 4, 8])('Tab then Enter mid-line, %i turns later, keeps the text before the caret', async turns => {
  outline = await openOutline(db.db, ['pq', 'rs'], 'b')
  outline.caret(1)
  outline.press('tab')
  await outline.turns(turns)
  outline.press('enter')
  await outline.settle()

  expect((await contents()).join('')).toBe('pqrs')
})

it('Enter before a multi-line paste has landed keeps one copy of each line', async () => {
  outline = await openOutline(db.db, ['pq', 'rs'], 'b')
  outline.paste('!\n@')
  outline.press('enter')
  await outline.settle()

  expect(await contents()).toEqual(['pq', '!', '@rs'])
})

it('text typed while Enter waits for the write lock goes after the split', async () => {
  outline = await openOutline(db.db, ['rs'], 'a')
  outline.caret(1)
  outline.hold()
  outline.press('enter')
  await outline.turns(3)
  outline.type('X')
  // The save of what was typed can reach the lock behind the split.
  outline.debounce()
  outline.type('Y')
  await outline.settle()

  expect(await contents()).toEqual(['r', 'XYs'])
  expect(outline.editor()).toMatchObject({id: 'a'})
  expect(outline.editor()!.view.state.selection.main.head).toBe(2)
})

it('Delete at the end joins what the next block holds when the merge runs', async () => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(2)
  outline.writeElsewhere('b', content => `${content}A`)
  outline.press('delete')
  await outline.settle()

  expect(await contents()).toEqual(['rstuA'])
  expect(outline.editor()?.view.state.doc.toString()).toBe('rstuA')
})

it('Tab then Delete at the end leaves the next block in one place', async () => {
  outline = await openOutline(db.db, ['pq', 'rs', 'tu'], 'b')
  outline.caret(2)
  outline.press('tab')
  outline.press('delete')
  await outline.settle()

  expect((await contents()).join('')).toBe('pqrstu')
})

it('text typed while Delete waits for the write lock stays before the join', async () => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(2)
  outline.hold()
  outline.press('delete')
  await outline.turns(3)
  outline.type('X')
  outline.debounce()
  outline.type('Y')
  await outline.settle()

  expect(await contents()).toEqual(['rsXYtu'])
  expect(outline.editor()!.view.state.selection.main.head).toBe(4)
})

it('Delete at the end is dropped if the caret leaves the end before the merge runs', async () => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(2)
  outline.hold()
  outline.press('delete')
  await outline.turns(3)
  outline.caret(0)
  outline.type('X')
  await outline.settle()

  expect(await contents()).toEqual(['Xrs', 'tu'])
})

it('an editor that closes while a split is failing leaves the whole text stored', async () => {
  outline = await openOutline(db.db, ['rs'], 'a')
  const {repo, unmount} = outline
  const refused = new Error('refused')
  repo.setRuntimeContributions(sameTxProcessorsFacet, 'test.refuse-split', [defineSameTxProcessor({
    name: 'test.refuseSplit',
    watches: {kind: 'event', events: [CORE_BLOCK_SPLIT_EVENT]},
    apply: async () => { unmount(); throw refused },
  })])
  outline.caret(1)
  await expect(outline.press('enter')).rejects.toBe(refused)
  await outline.settle()

  expect(await contents()).toEqual(['rs'])
})

it('Backspace leaves the caret at the join when the block above has just grown', async () => {
  outline = await openOutline(db.db, ['pq', 'rs'], 'b')
  outline.writeElsewhere('a', content => `${content}A`)
  void outline.press('backspace')
  await outline.settle()

  expect(await contents()).toEqual(['pqArs'])
  expect(outline.editor()).toMatchObject({id: 'a'})
  expect(outline.editor()!.view.state.selection.main.head).toBe(3)
})

it('Backspace leaves the caret at the join when the text above is stored with CRLF', async () => {
  outline = await openOutline(db.db, ['p\r\nq', 'rs'], 'b')
  outline.press('backspace')
  await outline.settle()

  const {view} = outline.editor()!
  expect(view.state.sliceDoc(view.state.selection.main.head)).toBe('rs')
})
