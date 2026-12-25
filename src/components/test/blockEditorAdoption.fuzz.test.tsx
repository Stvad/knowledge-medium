// @vitest-environment happy-dom
/**
 * Fuzz: a mounted `BlockEditor` against the store it saves to and hears from.
 * See `src/test/fuzz.ts` for tiers and `docs/fuzzing.md` for conventions.
 *
 * One case mounts the real editor and mixes typing (often back to an earlier
 * text), the debounce firing, an explicit flush, the editor being replaced by a
 * new one, writes to the block from elsewhere, and a held write lock that keeps
 * saves and their echoes in flight while typing goes on.
 *
 * The oracle knows only what the user typed and what was written elsewhere.
 * Writes take the lock in the order they are issued
 * (`src/data/pendingEditorContent.ts`), and a typed text is issued when it is
 * flushed, so `Model.issued` predicts the stored row without the editor's refs
 * or any `updatedAt`:
 *
 *  1. While the user's text is the newest, the editor shows exactly it: no echo
 *     of an older save, and no older write from elsewhere, replaces typing.
 *     Otherwise it shows that text or a write issued after it.
 *  2. Settled, the editor and the row both hold the last issued write. That
 *     also holds for the row when the editor unmounts instead.
 *  3. The editor commits once per flushed edit and never for text it adopted.
 *     Undo then redo therefore comes back to the same text.
 *
 * Stored text may hold CR and CRLF, which the editor shows as line breaks and
 * the row keeps until the user types.
 *
 * A second property follows the selection. Its texts hold no character twice,
 * so each one that outlives a change can be found again, and must be on the side
 * of the caret, or of each end of the selection, that it was on before.
 */
import { act, cleanup } from '@testing-library/react'
import fc from 'fast-check'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { releaseTestRepos } from '@/data/test/testRepoScope'
import { flushEditorContent } from '@/editor/contentFlush'
import { fuzzParams, fuzzTestTimeout, statefulFuzzGuard, isSmokeTier } from '@/test/fuzz'
import { BLOCK, ignoreSelectionChange, mountEditor, TYPED_WRITE, USER } from './blockEditorHarness'

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

const DEBOUNCE_MS = 300

const lineBreakArb = fc.constantFrom('\n', '\r\n', '\r')
const shown = (stored: string): string => stored.split(/\r\n|\r|\n/).join('\n')

type Op =
  | {kind: 'type'; at: number; remove: number; insert: string}
  /** Replace the text with one seen earlier, `back` texts ago. */
  | {kind: 'revert'; back: number}
  /** Type `insert`, let it start saving, and delete it again; `retype` then
   *  puts it back, so the unsaved text equals the one being saved. */
  | {kind: 'mistype'; at: number; insert: string; retype: boolean}
  | {kind: 'pause'} | {kind: 'flush'} | {kind: 'remount'} | {kind: 'toggleLock'} | {kind: 'land'}
  /** `back` null writes a text never seen before. */
  | {kind: 'elsewhere'; back: number | null; lineBreak: string}

const backArb = fc.nat(3)
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {weight: 4, arbitrary: fc.record({
    kind: fc.constant('type' as const), at: fc.nat(8), remove: fc.nat(2), insert: fc.constantFrom('', 'x', 'y\n'),
  })},
  {weight: 3, arbitrary: fc.record({kind: fc.constant('revert' as const), back: backArb})},
  {weight: 2, arbitrary: fc.record({
    kind: fc.constant('mistype' as const), at: fc.nat(8), insert: fc.constantFrom('x', 'y\n'), retype: fc.boolean(),
  })},
  {weight: 2, arbitrary: fc.constant({kind: 'pause' as const})},
  {weight: 2, arbitrary: fc.constant({kind: 'flush' as const})},
  {weight: 2, arbitrary: fc.constant({kind: 'remount' as const})},
  {weight: 2, arbitrary: fc.constant({kind: 'toggleLock' as const})},
  {weight: 2, arbitrary: fc.constant({kind: 'land' as const})},
  {weight: 3, arbitrary: fc.record({
    kind: fc.constant('elsewhere' as const), back: fc.option(backArb, {freq: 2}), lineBreak: lineBreakArb,
  })},
)

const caseArb = fc.record({
  initial: lineBreakArb.map(lineBreak => `a${lineBreak}b`),
  // The last write decides the settled text, so half the cases name it.
  ops: fc.tuple(
    fc.array(opArb, {minLength: 1, maxLength: 14}),
    fc.option(fc.record({
      kind: fc.constant('elsewhere' as const), back: fc.constant(null), lineBreak: lineBreakArb,
    }), {freq: 2}),
  ).map(([ops, last]): Op[] => last ? [...ops, last] : ops),
  /** Whether the editor hears that a save finished only after the writes queued
   *  behind it have landed too. */
  lateSaves: fc.boolean(),
  end: fc.constantFrom('settle' as const, 'settle' as const, 'unmount' as const),
})

type CaseInput = typeof caseArb extends fc.Arbitrary<infer T> ? T : never

class Model {
  /** As the editor shows it; every other text here is as the row holds it. */
  typed: string
  unflushed = false
  /** Content writes in the order they queued for the lock. */
  readonly issued: {text: string; by: 'user' | 'elsewhere'}[] = []
  readonly seen: string[]

  constructor(readonly initial: string) {
    this.typed = shown(initial)
    this.seen = [initial]
  }

  type(text: string): void {
    this.typed = text
    this.unflushed = true
    this.seen.push(text)
  }
  flush(): void {
    if (this.unflushed) this.issued.push({text: this.typed, by: 'user'})
    this.unflushed = false
  }
  elsewhere(text: string): void {
    this.issued.push({text, by: 'elsewhere'})
    this.seen.push(text)
  }
  earlier(back: number): string {
    return this.seen[Math.max(0, this.seen.length - 1 - back)]!
  }
  get stored(): string {
    return this.issued.at(-1)?.text ?? this.initial
  }
  get saves(): number {
    return this.issued.filter(write => write.by === 'user').length
  }
  /** What the editor may show right now. */
  get visible(): string[] {
    if (this.unflushed) return [this.typed]
    const lastTyped = this.issued.findLastIndex(write => write.by === 'user')
    return [this.typed, ...this.issued.slice(lastTyped + 1).map(write => shown(write.text))]
  }
}

/** Shapes the properties depend on reaching, counted over the run. */
const reached = {
  /** Typed back to the stored text while a save of something else is under way. */
  revertOverSave: 0,
  /** Settled on a write from elsewhere. */
  adopted: 0,
  /** The same, over a text or by a text the editor can't show as it is stored. */
  adoptedOverCarriageReturn: 0,
  adoptedCarriageReturn: 0,
  /** Written elsewhere while the editor held text it had not saved. */
  overwrittenByTyping: 0,
  /** Replaced the editor while a save of its typing had not landed. */
  remountedUnsaved: 0,
  /** Undo changed the text under the mounted editor. */
  undone: 0,
}

const CHARACTERS = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'

type SelectionStep =
  | {kind: 'select'; anchor: number; head: number}
  /** Type `count` new characters over the selection, and save. */
  | {kind: 'type'; count: number}
  /** Each hunk removes `remove` characters after `at` and puts `insert` new ones there. */
  | {kind: 'elsewhere'; hunks: {at: number; remove: number; insert: number}[]; lineBreak: string}
  | {kind: 'undo'} | {kind: 'redo'} | {kind: 'remount'}

const placeArb = fc.nat(12)
const selectArb = fc.oneof(
  placeArb.map(at => ({kind: 'select' as const, anchor: at, head: at})),
  fc.record({kind: fc.constant('select' as const), anchor: placeArb, head: placeArb}),
  // A short one, which a single hunk can remove whole.
  fc.tuple(placeArb, fc.constantFrom(1, 2), fc.boolean()).map(([from, length, back]) => ({
    kind: 'select' as const, anchor: back ? from + length : from, head: back ? from : from + length,
  })),
)
// A third of the changes find the selection as the change before left it.
const selectionStepsArb = fc.array(fc.tuple(fc.option(selectArb, {freq: 2}), fc.oneof(
  {weight: 2, arbitrary: fc.record({kind: fc.constant('type' as const), count: fc.integer({min: 1, max: 3})})},
  {weight: 4, arbitrary: fc.record({
    kind: fc.constant('elsewhere' as const),
    hunks: fc.array(fc.record({at: placeArb, remove: fc.nat(4), insert: fc.nat(2)}), {minLength: 1, maxLength: 3}),
    lineBreak: lineBreakArb,
  })},
  {weight: 3, arbitrary: fc.constant({kind: 'undo' as const})},
  {weight: 1, arbitrary: fc.constant({kind: 'redo' as const})},
  {weight: 1, arbitrary: fc.constant({kind: 'remount' as const})},
)), {minLength: 3, maxLength: 8}).map((steps): SelectionStep[] => steps.flat().filter(step => step !== null))

const reachedSelections = {
  /** Text changed on both sides of a caret, or of a selection, in one write. */
  changedAround: 0,
  /** Some of the selected text went, and some stayed. */
  partlyGone: 0,
  /** All of the selected text went. */
  gone: 0,
  undoneUnderSelection: 0,
}

describe('fuzz: a block editor and its stored row', () => {
  let sharedDb: TestDb
  const guard = statefulFuzzGuard()
  let stopIgnoring: () => void

  beforeAll(async () => {
    sharedDb = await createTestDb()
    stopIgnoring = ignoreSelectionChange()
  })
  afterAll(async () => {
    stopIgnoring()
    await sharedDb.cleanup()
  })

  const runCase = async ({initial, ops, lateSaves, end}: CaseInput): Promise<void> => {
    await resetTestDb(sharedDb.db)
    const editor = await mountEditor(sharedDb.db, initial)
    const {repo} = editor
    const live = () => editor.view.state.doc.toString()
    const model = new Model(initial)
    if (lateSaves) {
      const block = repo.block(BLOCK)
      const setContent = block.setContent.bind(block)
      vi.spyOn(block, 'setContent').mockImplementation(async content => {
        await setContent(content)
        await editor.fence()
      })
    }
    let lock: Awaited<ReturnType<typeof editor.hold>> | null = null
    let fresh = 0
    const writes: Promise<unknown>[] = []

    vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
    const pause = () => {
      act(() => { vi.advanceTimersByTime(DEBOUNCE_MS) })
      model.flush()
    }
    const save = () => {
      act(() => { flushEditorContent(editor.view) })
      model.flush()
    }
    const land = () => act(async () => { await editor.fence() })
    const unlock = async () => {
      const held = lock
      lock = null
      await act(async () => { await held?.release() })
    }
    const replace = (from: number, to: number, insert: string) => {
      const before = live()
      const after = before.slice(0, from) + insert + before.slice(to)
      if (after === before) return
      act(() => { editor.view.dispatch({changes: {from, to, insert}}) })
      if (after === editor.stored() && !model.unflushed && model.issued.at(-1)?.by === 'user') reached.revertOverSave++
      model.type(after)
    }

    try {
      for (const op of ops) {
        switch (op.kind) {
          case 'type': {
            const length = live().length
            const from = Math.min(op.at, length)
            replace(from, Math.min(from + op.remove, length), op.insert)
            break
          }
          case 'revert':
            replace(0, live().length, shown(model.earlier(op.back)))
            break
          case 'mistype': {
            const from = Math.min(op.at, live().length)
            replace(from, from, op.insert)
            save()
            expect(model.visible).toContain(live())
            replace(from, from + op.insert.length, '')
            if (op.retype) replace(from, from, op.insert)
            break
          }
          case 'pause':
            pause()
            break
          case 'flush':
            save()
            break
          case 'remount':
            act(() => { editor.remount() })
            model.flush()
            if (model.issued.at(-1)?.by === 'user' && model.typed !== editor.stored()) reached.remountedUnsaved++
            break
          case 'toggleLock':
            if (lock) await unlock()
            else await act(async () => { lock = await editor.hold() })
            break
          case 'land':
            if (!lock) await land()
            break
          case 'elsewhere': {
            const text = op.back === null ? `else${op.lineBreak}where ${++fresh}` : model.earlier(op.back)
            if (model.unflushed) reached.overwrittenByTyping++
            writes.push(editor.writeElsewhere(text))
            model.elsewhere(text)
            break
          }
        }
        expect(model.visible).toContain(live())
      }

      if (end === 'unmount') {
        editor.unmount()
        model.flush()
        await unlock()
        await editor.fence()
        expect(editor.stored()).toBe(model.stored)
        return
      }

      const settle = async () => {
        await unlock()
        pause()
        await land()
        // Would commit anything an adoption queued.
        pause()
        await land()
      }
      await settle()
      await Promise.all(writes)
      expect({live: live(), stored: editor.stored()}).toEqual({live: shown(model.stored), stored: model.stored})
      expect(await savesCommitted()).toBe(model.saves)
      if (model.issued.at(-1)?.by === 'elsewhere' && shown(model.stored) !== model.typed) {
        reached.adopted++
        if (model.stored.includes('\r')) reached.adoptedCarriageReturn++
        if ((model.issued.at(-2)?.text ?? initial).includes('\r')) reached.adoptedOverCarriageReturn++
      }

      await act(async () => { await repo.undo(ChangeScope.BlockDefault) })
      const undone = editor.stored()!
      if (undone !== model.stored) reached.undone++
      await settle()
      expect({live: live(), stored: editor.stored()}).toEqual({live: shown(undone), stored: undone})
      await act(async () => { await repo.redo(ChangeScope.BlockDefault) })
      await settle()
      expect({live: live(), stored: editor.stored()}).toEqual({live: shown(model.stored), stored: model.stored})
    } finally {
      await unlock()
      vi.useRealTimers()
      cleanup()
      // The unmount queues a last save, which a released Repo would refuse.
      await editor.fence()
      await releaseTestRepos([repo])
    }
  }

  const savesCommitted = async (): Promise<number> => (await sharedDb.db.get<{n: number}>(
    'SELECT count(*) AS n FROM command_events WHERE description = ?', [TYPED_WRITE],
  )).n

  it('never loses typing, and settles on the last write', async () => {
    await fc.assert(
      fc.asyncProperty(caseArb, input => guard.run(1, () => runCase(input))),
      fuzzParams(30),
    )
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())

  const runSelectionCase = async (lineBreak: string, steps: SelectionStep[]): Promise<void> => {
    await resetTestDb(sharedDb.db)
    let used = 0
    /** Characters no text of this case has held yet. */
    const unused = (count: number) => {
      used += count
      if (used > CHARACTERS.length) throw new Error('a case needs more characters than there are')
      return CHARACTERS.slice(used - count, used)
    }
    const editor = await mountEditor(sharedDb.db, `${unused(4)}${lineBreak}${unused(4)}`)
    const live = () => editor.view.state.doc.toString()
    const ends = () => {
      const {anchor, head} = editor.view.state.selection.main
      return {anchor, head}
    }

    /** Run `change`, which leaves the selection to the editor, and see what became of it. */
    const follow = async (change: () => Promise<unknown>, by: 'elsewhere' | 'undo' | 'redo') => {
      const before = {text: live(), ...ends()}
      await act(async () => { await change() })
      const after = {text: live(), ...ends()}
      expect(after.text).toBe(shown(editor.stored()!))

      const kept = [...before.text].filter(char => after.text.includes(char))
      const keptBefore = (at: {text: string}, end: number) => kept.filter(char => at.text.indexOf(char) < end)
      expect(
        {anchor: keptBefore(after, after.anchor), head: keptBefore(after, after.head)},
        `${JSON.stringify(before)} became ${JSON.stringify(after)}`,
      )
        .toEqual({anchor: keptBefore(before, before.anchor), head: keptBefore(before, before.head)})

      const from = Math.min(before.anchor, before.head)
      const to = Math.max(before.anchor, before.head)
      const selected = before.text.slice(from, to)
      const left = [...selected].filter(char => kept.includes(char)).length
      if (after.text.slice(0, from) !== before.text.slice(0, from) &&
        !after.text.endsWith(before.text.slice(to))) reachedSelections.changedAround++
      if (selected && !left) reachedSelections.gone++
      if (left && left < selected.length) reachedSelections.partlyGone++
      if (by === 'undo' && selected && after.text !== before.text) reachedSelections.undoneUnderSelection++
    }

    try {
      for (const step of steps) {
        switch (step.kind) {
          case 'select': {
            const {length} = live()
            act(() => { editor.view.dispatch({
              selection: {anchor: Math.min(step.anchor, length), head: Math.min(step.head, length)},
            }) })
            break
          }
          case 'type':
            act(() => {
              editor.view.dispatch(editor.view.state.replaceSelection(unused(step.count)))
              flushEditorContent(editor.view)
            })
            await act(async () => { await editor.fence() })
            break
          case 'elsewhere': {
            const chars = [...live()]
            for (const {at, remove, insert} of step.hunks) {
              chars.splice(Math.min(at, chars.length), remove, ...unused(insert))
            }
            const text = chars.map(char => char === '\n' ? step.lineBreak : char).join('')
            await follow(() => editor.writeElsewhere(text), 'elsewhere')
            expect(editor.stored()).toBe(text)
            break
          }
          case 'undo':
          case 'redo':
            await follow(() => editor.repo[step.kind](ChangeScope.BlockDefault), step.kind)
            break
          case 'remount': {
            const {from, to} = editor.view.state.selection.main
            act(() => { editor.remount() })
            const {main} = editor.view.state.selection
            expect({from: main.from, to: main.to}).toEqual({from, to})
            break
          }
        }
      }
    } finally {
      cleanup()
      await editor.fence()
      await releaseTestRepos([editor.repo])
    }
  }

  it('keeps the selection with the text around it', async () => {
    await fc.assert(
      fc.asyncProperty(lineBreakArb, selectionStepsArb, (lineBreak, steps) =>
        guard.run(1, () => runSelectionCase(lineBreak, steps))),
      fuzzParams(12),
    )
    if (isSmokeTier()) expect(Object.entries(reachedSelections).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())
})
