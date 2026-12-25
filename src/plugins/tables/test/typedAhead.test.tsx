// @vitest-environment happy-dom
/** Keys pressed over the grid before the writes of an earlier key have landed.
 *  Each test holds the write lock at one point of the earlier key's writes. */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { PropertyEditRefusedError } from '@/data/internals/propertyEditRefusal'
import { writePropertyText } from '@/data/internals/propertyValueEdits'
import { focusBlock, isEditingProp, peekFocusedBlockLocation } from '@/data/properties'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'
import { GRID_USER, HOST, mountGrid, NOTE, NOTE_FIELD, ROWS, TAGS, TAGS_FIELD, TEXT, turn, type MountedGrid } from './mountedGrid'

const USER = GRID_USER
vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))
// A test mounts a whole table: 0.3-0.9s each, measured on a quiet machine.
vi.setConfig({testTimeout: 30_000})

let db: TestDb
let grid: MountedGrid
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => { grid = await mountGrid(db) }, 20_000)
afterEach(async () => { await grid.unmount() }, 20_000)

const cell = async (row: number, column: number) => (await grid.stored())[row]![column]

const cursorOn = async (row: number, column: number) => {
  grid.clickCell(row, column)
  await grid.settle()
}

/** Run `open`, and stop with everything written but the edit mode it enters:
 *  that write is waiting for the lock, or is about to commit. */
const openWithoutEditor = async (open: () => void, hold: 'ahead' | 'inside' = 'ahead') => {
  const waiting = grid.holdNextFocusWrite(hold)
  open()
  await waiting
  await turn()
  expect(grid.focusedEditor()).toBeNull()
}

const COLUMNS = [{name: 'the row’s text', column: TEXT}, {name: 'a property', column: NOTE}]

describe.each(COLUMNS)('typing over $name', ({column}) => {
  it('keeps the letters typed after the first is saved and before the editor opens', async () => {
    await cursorOn(0, column)
    await openWithoutEditor(() => grid.type('a'))
    expect(await cell(0, column)).toEqual(['a'])
    grid.type('b')
    await turn()
    grid.type('c')
    await grid.settle()
    expect(grid.focusedEditor()?.state.doc.toString()).toBe('abc')
    grid.type('d')
    await cursorOn(1, column)
    expect(await cell(0, column)).toEqual(['abcd'])
  })

  it('puts a letter typed after a move in the cell moved to', async () => {
    await cursorOn(0, column)
    await openWithoutEditor(() => grid.type('a'))
    grid.pressKey('ArrowDown')
    await turn()
    grid.type('b')
    await grid.settle()
    expect(grid.focusedEditor()?.state.doc.toString()).toBe('b')
    expect(await cell(0, column)).toEqual(['a'])
    expect(await cell(1, column)).toEqual(['b'])
  })
})

it.each([
  {key: 'ArrowRight', to: {row: 0, column: NOTE}},
  {key: 'ArrowDown', to: {row: 1, column: TEXT}},
])('gives $key the keys at once when the cell it leaves is already entering edit mode', async ({key, to}) => {
  await cursorOn(0, TEXT)
  await openWithoutEditor(() => grid.type('a'), 'inside')
  grid.pressKey(key)
  expect(grid.pendingRow()).toBe(ROWS[to.row])
  // Its editor mounts, and only the cell the cursor is on may have DOM focus after that.
  grid.release()
  await vi.waitFor(() => expect(document.querySelector('.cm-editor')).not.toBeNull(), {interval: 1, timeout: 10_000})
  expect(grid.focusedEditor()).toBeNull()
  await grid.settle()
  expect(document.querySelector('.cm-editor')).toBeNull()
  grid.type('b')
  await grid.settle()
  expect(await cell(0, TEXT)).toEqual(['a'])
  expect(await cell(to.row, to.column)).toEqual(['b'])
})

it('writes nothing for a move between columns with no cell opening', async () => {
  await cursorOn(0, TEXT)
  const requested = grid.repo.writesRequested
  grid.pressKey('ArrowRight')
  await turn()
  expect(grid.repo.writesRequested).toBe(requested)
  grid.type('a')
  await grid.settle()
  expect(await cell(0, NOTE)).toEqual(['a'])
})

it('stays on the row moved to before the first letter was saved', async () => {
  await cursorOn(0, NOTE)
  grid.hold()
  grid.type('a')
  await turn()
  grid.pressKey('ArrowDown')
  await grid.settle()
  expect(peekFocusedBlockLocation(grid.uiStateBlock)?.blockId).toBe(ROWS[1])
  expect(grid.uiStateBlock.peekProperty(isEditingProp)).toBe(false)
  expect(await cell(0, NOTE)).toEqual(['a'])
})

it('stays in a cell opened while the move to it was still being written', async () => {
  await cursorOn(0, TEXT)
  grid.hold()
  grid.pressKey('ArrowDown')
  await turn()
  grid.pressKey('ArrowDown')
  await turn()
  grid.type('a')
  await grid.settle()
  expect(grid.focusedEditor()?.state.doc.toString()).toBe('a')
  expect(await cell(2, TEXT)).toEqual(['a'])
})

it('keeps taking letters when an earlier open finishes first', async () => {
  await cursorOn(0, NOTE)
  await openWithoutEditor(() => grid.type('a'))
  grid.pressKey('ArrowDown')
  await turn()
  grid.type('b')
  await turn()
  const waiting = grid.holdNextFocusWrite()
  grid.release()
  await waiting
  expect(await cell(1, NOTE)).toEqual(['b'])
  grid.type('c')
  await grid.settle()
  expect(await cell(1, NOTE)).toEqual(['bc'])
})

it('opens a list without its first letter, and adds the next to the open member', async () => {
  await grid.repo.tx(tx => writePropertyText(tx, ROWS[0], TAGS_FIELD, 'member'), {scope: ChangeScope.BlockDefault})
  await cursorOn(0, TAGS)
  await openWithoutEditor(() => grid.type('a'))
  grid.type('b')
  await grid.settle()
  expect(await cell(0, TAGS)).toEqual(['memberb'])
})

it('writes nothing over a row of a read-only graph', async () => {
  await cursorOn(0, TEXT)
  grid.repo.setReadOnly(true)
  const setContent = vi.spyOn(grid.repo.block(ROWS[0]), 'setContent').mockResolvedValue()
  grid.type('a')
  await grid.settle()
  expect(peekFocusedBlockLocation(grid.uiStateBlock)?.blockId).toBe(ROWS[0])
  expect(setContent).not.toHaveBeenCalled()
})

it('takes a letter typed over a row whose text was just left', async () => {
  // Edit mode must not wait for the editor's own exit, a frame after its blur.
  vi.stubGlobal('requestAnimationFrame', () => 0)
  await cursorOn(0, TEXT)
  grid.type('a')
  await grid.settle()
  grid.pressKey('Escape')
  await grid.settle()
  expect(grid.focusedEditor()).toBeNull()
  grid.type('b')
  await grid.settle()
  expect(await cell(0, TEXT)).toEqual(['ab'])
})

it('steps to the next row, not into the row’s notes, when its text was just left', async () => {
  await grid.repo.tx(tx => tx.create({
    id: 'note-0', workspaceId: grid.repo.activeWorkspaceId!, parentId: ROWS[0], orderKey: 'z0', content: 'note',
  }), {scope: ChangeScope.BlockDefault})
  await cursorOn(0, TEXT)
  grid.pressKey('Enter')
  await grid.settle()
  grid.hold()
  grid.pressKey('Escape')
  await turn()
  await turn()
  grid.pressKey('ArrowDown')
  await grid.settle()
  expect(peekFocusedBlockLocation(grid.uiStateBlock)?.blockId).toBe(ROWS[1])
  expect(grid.uiStateBlock.peekProperty(isEditingProp)).toBe(false)
})

it('does not clear a value that is still opening', async () => {
  await cursorOn(0, NOTE)
  await openWithoutEditor(() => grid.type('a'))
  grid.pressKey('Backspace')
  await turn()
  grid.type('b')
  await grid.settle()
  expect(await cell(0, NOTE)).toEqual(['ab'])
})

it('leaves a property unset when the cursor moves on before its blank cell opened', async () => {
  await cursorOn(0, NOTE)
  await openWithoutEditor(() => grid.pressKey('Enter'))
  expect(await cell(0, NOTE)).toEqual([''])
  grid.pressKey('ArrowDown')
  await grid.settle()
  expect(await cell(0, NOTE)).toEqual([])
  const fields = await db.db.getAll('SELECT id FROM blocks WHERE parent_id = ? AND reference_target_id = ? AND deleted = 0', [ROWS[0], NOTE_FIELD])
  expect(fields).toEqual([])
})

it('keeps a value emptied later set to blank, though its cell was left before it first opened', async () => {
  await cursorOn(0, NOTE)
  await openWithoutEditor(() => grid.type('a'))
  grid.pressKey('ArrowDown')
  await grid.settle()
  await cursorOn(0, NOTE)
  grid.pressKey('Enter')
  await grid.settle()
  const view = grid.focusedEditor()!
  expect(view.state.doc.toString()).toBe('a')
  view.dispatch({changes: {from: 0, to: 1}, userEvent: 'delete.backward'})
  await cursorOn(1, NOTE)
  expect(await cell(0, NOTE)).toEqual([''])
})

it('leaves a property unset when focus leaves the table before its blank cell opened', async () => {
  await cursorOn(0, NOTE)
  await openWithoutEditor(() => grid.pressKey('Enter'))
  void focusBlock(grid.uiStateBlock, HOST)
  await grid.settle()
  expect(peekFocusedBlockLocation(grid.uiStateBlock)?.blockId).toBe(HOST)
  expect(await cell(0, NOTE)).toEqual([])
})

it('opens a cell after one that was refused', async () => {
  await cursorOn(0, NOTE)
  vi.spyOn(grid.repo, 'tx').mockRejectedValueOnce(new PropertyEditRefusedError('read-only', 'refused'))
  grid.type('a')
  await grid.settle()
  expect(await cell(0, NOTE)).toEqual([])
  grid.type('b')
  await grid.settle()
  expect(await cell(0, NOTE)).toEqual(['b'])
})

describe('a property cell opened again before its closed editor finished', () => {
  it('keeps the letter typed over it', async () => {
    await cursorOn(0, NOTE)
    grid.type('a')
    await grid.settle()
    grid.hold()
    grid.pressKey('Escape')
    await turn()
    await turn()
    grid.type('b')
    await turn()
    // On to another row, so nothing but the closed editor's finish writes the cell last.
    grid.pressKey('ArrowDown')
    await grid.settle()
    expect(await cell(0, NOTE)).toEqual(['b'])
  })

  it('takes what is typed into a blank draft, and removes one left blank', async () => {
    const reopenBlankDraft = async () => {
      await cursorOn(0, NOTE)
      grid.pressKey('Enter')
      await grid.settle()
      grid.hold()
      grid.pressKey('Escape')
      await turn()
      await turn()
      grid.pressKey('Enter')
      await grid.settle()
      expect(grid.focusedEditor()?.state.doc.toString()).toBe('')
    }
    await reopenBlankDraft()
    await cursorOn(1, NOTE)
    expect(await cell(0, NOTE)).toEqual([])
    await reopenBlankDraft()
    grid.type('b')
    await cursorOn(1, NOTE)
    expect(await cell(0, NOTE)).toEqual(['b'])
  })
})
