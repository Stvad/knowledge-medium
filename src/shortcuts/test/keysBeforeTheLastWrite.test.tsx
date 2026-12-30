// @vitest-environment happy-dom
/** A structural key pressed before an earlier key's write has landed either
 *  does what it would have done a moment later or does nothing: no text is
 *  lost, doubled or written from a copy that has gone stale. */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { openOutline, type OpenOutline } from '@/components/test/outlineHarness'
import { ChangeScope, CORE_BLOCK_SPLIT_EVENT, defineSameTxProcessor } from '@/data/api'
import { sameTxProcessorsFacet } from '@/data/facets'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { aliasDataExtension } from '@/plugins/alias/dataExtension'
import { referencesDataExtension } from '@/plugins/references/dataExtension'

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

it('an editor that closes while a split is failing keeps what was typed meanwhile too', async () => {
  outline = await openOutline(db.db, ['rs'], 'a')
  const {repo, unmount} = outline
  repo.setRuntimeContributions(sameTxProcessorsFacet, 'test.refuse-split', [defineSameTxProcessor({
    name: 'test.refuseSplit',
    watches: {kind: 'event', events: [CORE_BLOCK_SPLIT_EVENT]},
    apply: async () => { unmount(); throw new Error('refused') },
  })])
  outline.caret(1)
  outline.hold()
  outline.press('enter').catch(() => {})
  await outline.turns(4)
  outline.type('X')
  await outline.settle()

  expect(await contents()).toEqual(['rXs'])
})

it('Delete joining a block this one references keeps the retargeted reference', async () => {
  const idOf = (ix: number) => `0000000${ix}-0000-4000-8000-000000000000`
  const [into, from] = [idOf(0), idOf(1)]
  outline = await openOutline(db.db, [`see ((${from}))`, ' more'], into,
    {idOf, extensions: [referencesDataExtension, aliasDataExtension]})
  await outline.repo.tx(tx => tx.update(into, {references: [{id: from, alias: from}]}), {scope: ChangeScope.BlockDefault})
  await outline.settle()
  outline.caret(outline.editor()!.view.state.doc.length)
  outline.press('delete')
  await outline.settle()
  outline.type('Z')
  await outline.settle()

  expect(await contents()).toEqual([`see ((${into}))Z more`])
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

it.each([0, 1, 2, 4, 8])('two quick Enters mid-text make two splits, %i turns apart', async turns => {
  outline = await openOutline(db.db, ['rs'], 'a')
  outline.caret(1)
  outline.press('enter')
  await outline.turns(turns)
  outline.press('enter')
  await outline.settle()

  expect(await contents()).toEqual(['r', '', 's'])
})

it.each([0, 1, 3, 6])('an auto-closed bracket typed %i turns after Enter goes after the split', async turns => {
  outline = await openOutline(db.db, ['rs'], 'a')
  outline.caret(1)
  outline.press('enter')
  await outline.turns(turns)
  const {view} = outline.editor()!
  const {head} = view.state.selection.main
  view.dispatch({changes: {from: head, insert: '()'}, selection: {anchor: head + 1}})
  await outline.settle()

  expect(await contents()).toEqual(['r', '()s'])
  expect(outline.editor()!.view.state.selection.main.head).toBe(1)
})

// In the app the editor deletes the character before the caret unless the action
// prevents it, so that is what an unprevented Backspace does here.
it.each([
  ['mid-text', 'rs', 1],
  ['at the end', 'rs', 2],
] as const)('Backspace while Enter %s is waiting takes the Enter back', async (_, text, caret) => {
  outline = await openOutline(db.db, [text, 'tu'], 'a')
  outline.caret(caret)
  outline.hold()
  outline.press('enter')
  await outline.turns(3)
  outline.press('backspace', {orDelete: true})
  await outline.settle()

  expect(await contents()).toEqual([text, 'tu'])
  expect(outline.editor()).toMatchObject({id: 'a'})
  expect(outline.editor()!.view.state.selection.main.head).toBe(caret)
})

it.each([
  ['mid-text', 1],
  ['at the end', 2],
] as const)('Enter %s and then Backspace, however soon, leave the text and the caret as they were', async (_, caret) => {
  for (let turns = 0; turns <= 16; turns++) {
    await resetTestDb(db.db)
    outline = await openOutline(db.db, ['rs', 'tu'], 'a')
    outline.caret(caret)
    outline.press('enter')
    await outline.turns(turns)
    outline.press('backspace', {orDelete: true})
    await outline.settle()

    const {view} = outline.editor()!
    expect({turns, rows: await contents(), text: view.state.doc.toString(), caret: view.state.selection.main.head})
      .toEqual({turns, rows: ['rs', 'tu'], text: 'rs', caret})
    await outline.close()
  }
}, 30_000)

it.each([
  ['mid-text', 1, ['r', 's', 'tuX']],
  ['at the end', 2, ['rs', '', 'tuX']],
] as const)('Backspace taking back an Enter %s does not undo a write that commits first', async (_, caret, left) => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(caret)
  const {undoManager} = outline.repo
  // The split is recorded, and the caret has not moved to its block yet.
  const stop = undoManager.subscribe(ChangeScope.BlockDefault, () => {
    stop()
    outline.press('backspace')
    outline.writeElsewhere('b', content => `${content}X`)
  })
  const undo = vi.spyOn(outline.repo, 'undo')
  outline.press('enter')
  await outline.settle()

  expect(undo).toHaveBeenCalledOnce()
  expect(await contents()).toEqual(left)
  expect(outline.editor()!.id).toBe((await outline.rows())[1].id)
  expect(outline.editor()!.view.state.selection.main.head).toBe(0)
})

it('Backspace taking back an Enter does not undo a later write to the split block', async () => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(1)
  const {undoManager} = outline.repo
  // Both writes are recorded before the one that moves the caret begins.
  let recorded = 0
  const stop = undoManager.subscribe(ChangeScope.BlockDefault, () => {
    recorded++
    if (recorded === 1) outline.writeElsewhere('a', content => `${content}X`)
    if (recorded === 2) { stop(); outline.press('backspace') }
  })
  const undo = vi.spyOn(outline.repo, 'undo')
  outline.press('enter')
  await outline.settle()

  expect(undo).toHaveBeenCalledOnce()
  expect(await contents()).toEqual(['r', 'sX', 'tu'])
})

it('Backspace takes back an Enter pressed while the text before it was not stored yet', async () => {
  outline = await openOutline(db.db, ['rs', 'tu'], 'a')
  outline.caret(2)
  outline.type('X')
  // The new block is recorded, and the caret has not moved to it yet.
  const stop = outline.repo.undoManager.subscribe(ChangeScope.BlockDefault, () => {
    stop()
    outline.press('backspace')
  })
  const undo = vi.spyOn(outline.repo, 'undo')
  outline.press('enter')
  await outline.settle()

  expect(undo).toHaveBeenCalledOnce()
  expect(await contents()).toEqual(['rsX', 'tu'])
  expect(outline.editor()).toMatchObject({id: 'a'})
})

/** Press a move that sees no row redrawn, as when the next move undoes it before
 *  either is drawn: the move then finishes on a timer. */
const pressMoveNothingRedraws = () => {
  vi.stubGlobal('MutationObserver', class { observe() {} disconnect() {} })
  try {
    outline.press('moveDown')
  } finally {
    vi.unstubAllGlobals()
  }
}

it('settling finishes a move that is waiting on a timer', async () => {
  outline = await openOutline(db.db, ['pq', 'rs', 'tu'], 'b')
  pressMoveNothingRedraws()
  await outline.settle()

  expect(outline.busy()).toBe(false)
  expect(await contents()).toEqual(['pq', 'tu', 'rs'])
})

// A test that fails before it settles must report that failure, not hang in
// cleanup: the `afterEach` here is what would time out.
it('closing finishes a move that is waiting on a timer', async () => {
  outline = await openOutline(db.db, ['pq', 'rs', 'tu'], 'b')
  pressMoveNothingRedraws()

  expect(outline.busy()).toBe(true)
})
