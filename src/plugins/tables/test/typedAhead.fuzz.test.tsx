// @vitest-environment happy-dom
/**
 * Fuzz: letters typed over a mounted table, with cursor moves between them,
 * each at any moment of the earlier keys' writes.
 *
 * The oracle is the generator's own sheet: the text each cell should hold,
 * edited at the key press and never told what the grid did. Its rules are what
 * the same keys do with a pause after each: a letter over a row's text appends,
 * a letter over a string replaces it, a letter over a list only opens it (it
 * would replace a member), and every letter after the first is appended until
 * the cursor leaves the cell. Letters go wherever DOM focus is, as a browser
 * sends them, so one that finds neither the grid's keys nor an editor is lost
 * and shows up as a missing letter. The result is read back with SQL.
 *
 * `hold` takes the write lock, so the writes of every later key queue behind it
 * while React and the shortcut system carry on.
 *
 * Not generated, because a pause changes what they mean: Enter while a cell is
 * open (it opens, or it ends an edit), and arrows inside an open editor.
 */
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { ChangeScope } from '@/data/api'
import { writePropertyText } from '@/data/internals/propertyValueEdits'
import { createTestDb, type TestDb } from '@/data/test/createTestDb'
import { fuzzParams, fuzzTestTimeout, isSmokeTier, statefulFuzzGuard } from '@/test/fuzz'
import { GRID_USER, mountGrid, NOTE, NOTE_FIELD, ROWS, TAGS, TAGS_FIELD, TEXT, turn, type MountedGrid } from './mountedGrid'

const USER = GRID_USER
vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

let db: TestDb
let grid: MountedGrid
beforeAll(async () => { db = await createTestDb() })
afterAll(async () => { await db.cleanup() })
beforeEach(async () => { grid = await mountGrid(db) }, 60_000)
afterEach(async () => { await grid.unmount() }, 60_000)
// Its own afterEach runs before the one above, so an interrupted case ends first.
const guard = statefulFuzzGuard()

interface Cell { row: number; column: number }

type Op =
  | {kind: 'letter'; letter: string}
  | {kind: 'enter' | 'escape' | 'backspace' | 'hold' | 'release'}
  | {kind: 'click'; cell: Cell}
  | {kind: 'arrow'; key: keyof typeof ARROWS}

const ARROWS = {ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1]} as const

interface Step {
  op: Op
  /** Event-loop turns before the next step; `settle` waits for every write. */
  gap: number | 'settle'
}

const plain = <K extends string>(...kinds: K[]) => fc.record({kind: fc.constantFrom(...kinds)})

const stepArb: fc.Arbitrary<Step> = fc.record({
  op: fc.oneof(
    {weight: 6, arbitrary: fc.record({kind: fc.constant('letter' as const), letter: fc.constantFrom(...'abcdefgh')})},
    {weight: 1, arbitrary: plain('enter')},
    {weight: 1, arbitrary: plain('hold')},
    {weight: 1, arbitrary: plain('escape', 'backspace', 'release')},
    {weight: 1, arbitrary: fc.record({kind: fc.constant('click' as const),
      cell: fc.record({row: fc.nat(ROWS.length - 1), column: fc.constantFrom(TEXT, NOTE, TAGS)})})},
    {weight: 1, arbitrary: fc.record({kind: fc.constant('arrow' as const),
      key: fc.constantFrom(...Object.keys(ARROWS) as (keyof typeof ARROWS)[])})},
  ),
  gap: fc.oneof(
    {weight: 5, arbitrary: fc.nat(3)},
    {weight: 1, arbitrary: fc.integer({min: 4, max: 12})},
    {weight: 1, arbitrary: fc.constant('settle' as const)},
  ),
})

/** What each column of every row holds at the start; '' leaves a property unset. */
const startArb = fc.tuple(fc.constantFrom('', 'tt'), fc.constantFrom('', 'vv'), fc.constantFrom('', 'mm'))

/** Turns React and the shortcut system need after a move before the row's keys
 *  are bound again: two presses are never closer than that. */
const REBIND_TURNS = 3

const reached = {typedAhead: 0, leftOpening: 0}

const runCase = async (start: readonly [string, string, string], steps: readonly Step[]) => {
  const {repo} = grid
  await repo.tx(async tx => {
    for (const id of ROWS) {
      await tx.update(id, {content: start[TEXT]})
      await writePropertyText(tx, id, NOTE_FIELD, start[NOTE])
      await writePropertyText(tx, id, TAGS_FIELD, start[TAGS])
    }
  }, {scope: ChangeScope.BlockDefault})
  grid.clickCell(0, TEXT)
  await grid.settle()

  const sheet = ROWS.map(() => [...start])
  let at: Cell = {row: 0, column: TEXT}
  /** A key has opened the cursor's cell since the cursor came to it. */
  let open = false
  const moveTo = (cell: Cell) => {
    if (open && !grid.focusedEditor()) reached.leftOpening++
    at = cell
    open = false
  }

  for (const {op, gap} of steps) {
    const editor = grid.focusedEditor()
    switch (op.kind) {
      case 'hold': grid.hold(); break
      case 'release': grid.release(); break
      case 'letter': {
        const row = sheet[at.row]!
        if (open || at.column === TEXT) row[at.column] += op.letter
        else if (at.column === NOTE) row[NOTE] = op.letter
        if (open && !editor) reached.typedAhead++
        grid.type(op.letter)
        open = true
        break
      }
      case 'enter':
        if (open) continue
        grid.pressKey('Enter')
        open = true
        break
      case 'escape':
        if (!open || !editor) continue
        grid.pressKey('Escape')
        open = false
        break
      case 'backspace':
        if (editor) continue
        grid.pressKey('Backspace')
        // On a cell that is opening it does nothing.
        if (!open && at.column !== TEXT) sheet[at.row]![at.column] = ''
        break
      case 'click':
        // A click on the text of the cursor's row edits in place: not the grid's move.
        if (op.cell.column === TEXT && op.cell.row === at.row) continue
        grid.clickCell(op.cell.row, op.cell.column)
        moveTo(op.cell)
        break
      case 'arrow': {
        const [down, right] = ARROWS[op.key]
        const cell = {row: at.row + down, column: at.column + right}
        if (editor || !sheet[cell.row] || sheet[cell.row]![cell.column] === undefined) continue
        grid.pressKey(op.key)
        moveTo(cell)
        break
      }
    }
    if (gap === 'settle') await grid.settle()
    else for (let i = 0; i < REBIND_TURNS + gap; i++) await turn()
  }

  // Leave the last cell, so an editor still open saves its text.
  await grid.settle()
  grid.clickCell(at.row === 0 ? 1 : 0, TEXT)
  await grid.settle()
  expect(await grid.stored()).toEqual(
    sheet.map(row => row.map((text, column) => text === '' && column !== TEXT ? [] : [text])))
}

it('every letter lands once, in order, in the cell the cursor was on', async () => {
  Object.assign(reached, {typedAhead: 0, leftOpening: 0})
  await fc.assert(
    fc.asyncProperty(startArb, fc.array(stepArb, {minLength: 4, maxLength: 12}), (start, steps) =>
      guard.run(1, () => runCase(start, steps))),
    fuzzParams(10),
  )
  if (isSmokeTier()) {
    expect(reached.typedAhead).toBeGreaterThan(0)
    expect(reached.leftOpening).toBeGreaterThan(0)
  }
}, fuzzTestTimeout())
