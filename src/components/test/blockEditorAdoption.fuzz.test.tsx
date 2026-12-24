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

const INITIAL = 'ab'
const DEBOUNCE_MS = 300

type Op =
  | {kind: 'type'; at: number; remove: number; insert: string}
  /** Replace the text with one seen earlier, `back` texts ago. */
  | {kind: 'revert'; back: number}
  /** Type `insert`, let it start saving, and delete it again; `retype` then
   *  puts it back, so the unsaved text equals the one being saved. */
  | {kind: 'mistype'; at: number; insert: string; retype: boolean}
  | {kind: 'pause'} | {kind: 'flush'} | {kind: 'remount'} | {kind: 'toggleLock'} | {kind: 'land'}
  /** `back` null writes a text never seen before. */
  | {kind: 'elsewhere'; back: number | null}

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
    kind: fc.constant('elsewhere' as const), back: fc.option(backArb, {freq: 2}),
  })},
)

const caseArb = fc.record({
  // The last write decides the settled text, so half the cases name it.
  ops: fc.tuple(
    fc.array(opArb, {minLength: 1, maxLength: 14}),
    fc.option(fc.constant({kind: 'elsewhere' as const, back: null}), {freq: 2}),
  ).map(([ops, last]): Op[] => last ? [...ops, last] : ops),
  /** Whether the editor hears that a save finished only after the writes queued
   *  behind it have landed too. */
  lateSaves: fc.boolean(),
  end: fc.constantFrom('settle' as const, 'settle' as const, 'unmount' as const),
})

type CaseInput = typeof caseArb extends fc.Arbitrary<infer T> ? T : never

class Model {
  typed = INITIAL
  unflushed = false
  /** Content writes in the order they queued for the lock. */
  readonly issued: {text: string; by: 'user' | 'elsewhere'}[] = []
  readonly seen: string[] = [INITIAL]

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
    return this.issued.at(-1)?.text ?? INITIAL
  }
  get saves(): number {
    return this.issued.filter(write => write.by === 'user').length
  }
  /** What the editor may show right now. */
  get visible(): string[] {
    if (this.unflushed) return [this.typed]
    const lastTyped = this.issued.findLastIndex(write => write.by === 'user')
    return [this.typed, ...this.issued.slice(lastTyped + 1).map(write => write.text)]
  }
}

/** Shapes the properties depend on reaching, counted over the run. */
const reached = {
  /** Typed back to the stored text while a save of something else is under way. */
  revertOverSave: 0,
  /** Settled on a write from elsewhere. */
  adopted: 0,
  /** Written elsewhere while the editor held text it had not saved. */
  overwrittenByTyping: 0,
  /** Replaced the editor while a save of its typing had not landed. */
  remountedUnsaved: 0,
  /** Undo changed the text under the mounted editor. */
  undone: 0,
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

  const runCase = async ({ops, lateSaves, end}: CaseInput): Promise<void> => {
    await resetTestDb(sharedDb.db)
    const editor = await mountEditor(sharedDb.db, INITIAL)
    const {repo} = editor
    const live = () => editor.view.state.doc.toString()
    const model = new Model()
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
            replace(0, live().length, model.earlier(op.back))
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
            const text = op.back === null ? `elsewhere ${++fresh}` : model.earlier(op.back)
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
      expect({live: live(), stored: editor.stored()}).toEqual({live: model.stored, stored: model.stored})
      expect(await savesCommitted()).toBe(model.saves)
      if (model.issued.at(-1)?.by === 'elsewhere' && model.stored !== model.typed) reached.adopted++

      await act(async () => { await repo.undo(ChangeScope.BlockDefault) })
      const undone = editor.stored()!
      if (undone !== model.stored) reached.undone++
      await settle()
      expect({live: live(), stored: editor.stored()}).toEqual({live: undone, stored: undone})
      await act(async () => { await repo.redo(ChangeScope.BlockDefault) })
      await settle()
      expect({live: live(), stored: editor.stored()}).toEqual({live: model.stored, stored: model.stored})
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
})
