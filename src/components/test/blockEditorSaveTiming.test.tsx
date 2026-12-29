// @vitest-environment happy-dom
/** Pins when an open editor saves on its own: at least every
 *  two seconds while the typing never pauses, and when the page is hidden. */
import { act, cleanup } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { BLOCK, ignoreSelectionChange, mountEditor, USER } from './blockEditorHarness'

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

let sharedDb: TestDb
let stopIgnoring: () => void
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  stopIgnoring = ignoreSelectionChange()
})
afterEach(() => {
  vi.useRealTimers()
  cleanup()
  stopIgnoring()
  vi.restoreAllMocks()
})

it('saves typing that never pauses, before the typing ends', async () => {
  const editor = await mountEditor(sharedDb.db, '')
  const save = vi.spyOn(editor.repo.block(BLOCK), 'setContent').mockResolvedValue(undefined)
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
  const typeFor = (ms: number) => {
    for (let at = 0; at < ms; at += 100) {
      act(() => { editor.view.dispatch({changes: {from: editor.view.state.doc.length, insert: 'x'}}) })
      vi.advanceTimersByTime(100)
    }
  }
  typeFor(1_900)
  expect(save).not.toHaveBeenCalled()
  typeFor(200)
  expect(save).toHaveBeenCalledTimes(1)
  typeFor(2_000)
  expect(save).toHaveBeenCalledTimes(2)
  vi.advanceTimersByTime(300)
  expect(save).toHaveBeenLastCalledWith('x'.repeat(41))
})

it('saves when the page is hidden, not when it shows again', async () => {
  const editor = await mountEditor(sharedDb.db, 'first')
  const save = vi.spyOn(editor.repo.block(BLOCK), 'setContent').mockResolvedValue(undefined)
  const setVisibility = (state: DocumentVisibilityState) => {
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue(state)
    document.dispatchEvent(new Event('visibilitychange'))
  }
  vi.useFakeTimers({toFake: ['setTimeout', 'clearTimeout', 'Date']})
  act(() => { editor.view.dispatch({changes: {from: 5, insert: ' typed'}}) })
  setVisibility('visible')
  expect(save).not.toHaveBeenCalled()
  setVisibility('hidden')
  expect(save).toHaveBeenCalledExactlyOnceWith('first typed')
})
