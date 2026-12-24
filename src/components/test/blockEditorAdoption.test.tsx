// @vitest-environment happy-dom
/**
 * Which stored changes a mounted editor takes over its own text: a write from
 * elsewhere, never an echo of what it saved itself. The general property is
 * `blockEditorAdoption.fuzz.test.tsx`.
 */
import { act, cleanup } from '@testing-library/react'
import { ExternalChange } from '@uiw/react-codemirror'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { flushEditorContent } from '@/editor/contentFlush'
import { BLOCK, ignoreSelectionChange, mountEditor, USER } from './blockEditorHarness'

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

describe('what a mounted editor adopts from the store', () => {
  let sharedDb: TestDb
  let stopIgnoring: () => void
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    stopIgnoring = ignoreSelectionChange()
  })
  afterEach(() => {
    cleanup()
    stopIgnoring()
  })

  it('keeps a deletion typed before the deleted text was stored', async () => {
    const {view, fence, stored} = await mountEditor(sharedDb.db, 'first')
    act(() => {
      view.dispatch({changes: {from: 5, insert: ' x'}})
      flushEditorContent(view)
      view.dispatch({changes: {from: 5, to: 7}})
    })
    await act(fence)
    expect(stored()).toBe('first x')
    expect(view.state.doc.toString()).toBe('first')

    act(() => flushEditorContent(view))
    await act(fence)
    expect(stored()).toBe('first')
  })

  it('shows a write from elsewhere that lands right behind its own save', async () => {
    const {view, hold, fence, stored, writeElsewhere} = await mountEditor(sharedDb.db, 'first')
    const lock = await hold()
    act(() => {
      view.dispatch({changes: {from: 5, insert: ' x'}})
      flushEditorContent(view)
    })
    const write = writeElsewhere('elsewhere')
    await act(async () => {
      await lock.release()
      await write
      await fence()
    })
    expect(stored()).toBe('elsewhere')
    expect(view.state.doc.toString()).toBe('elsewhere')
  })

  it('leaves text a paste shows ahead of its own write', async () => {
    const {view, writeElsewhere} = await mountEditor(sharedDb.db, 'first')
    act(() => view.dispatch({
      changes: {from: 5, insert: ' pasted'}, annotations: ExternalChange.of(true),
    }))
    await act(() => writeElsewhere('elsewhere'))
    expect(view.state.doc.toString()).toBe('first pasted')
  })

  it('shows a synced write that carries the same timestamp as the text it replaces', async () => {
    const {repo, view, stored} = await mountEditor(sharedDb.db, 'first')
    const row = repo.block(BLOCK).peek()!
    act(() => { repo.cache.applySyncArrival(BLOCK, {...row, content: 'synced'}) })
    expect(stored()).toBe('synced')
    expect(view.state.doc.toString()).toBe('synced')
  })
})
