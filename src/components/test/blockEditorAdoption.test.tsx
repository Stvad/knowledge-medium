// @vitest-environment happy-dom
/**
 * Which stored changes a mounted editor takes over its own text: a write from
 * elsewhere, never an echo of what it saved itself. The general property is
 * `blockEditorAdoption.fuzz.test.tsx`.
 */
import { act, cleanup } from '@testing-library/react'
import { ExternalChange } from '@uiw/react-codemirror'
import type { EditorView } from '@codemirror/view'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { flushEditorContent } from '@/editor/contentFlush'
import { toggleMarkdownBold } from '@/utils/codemirror'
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

  it.each([['the editor that typed', false], ['the editor that replaced it', true]])(
    'shows a write from elsewhere that landed before %s heard of the save', async (_name, replaced) => {
      const editor = await mountEditor(sharedDb.db, 'first')
      const block = editor.repo.block(BLOCK)
      const setContent = block.setContent.bind(block)
      vi.spyOn(block, 'setContent').mockImplementation(async content => {
        await setContent(content)
        await editor.fence()
      })
      act(() => {
        editor.view.dispatch({changes: {from: 5, insert: ' x'}})
        flushEditorContent(editor.view)
      })
      if (replaced) act(() => editor.remount())
      await act(() => editor.writeElsewhere('elsewhere'))
      await act(editor.fence)
      await vi.waitFor(() => expect(editor.view.state.doc.toString()).toBe('elsewhere'))
      expect(editor.stored()).toBe('elsewhere')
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

  describe('text stored with carriage returns', () => {
    it('is shown without storing it again', async () => {
      const {view, fence, stored} = await mountEditor(sharedDb.db, 'a\r\nb\rc')
      act(() => flushEditorContent(view))
      await act(fence)
      expect(view.state.doc.toString()).toBe('a\nb\nc')
      expect(stored()).toBe('a\r\nb\rc')
    })

    it('gives way to a newer write, and typing adds to that', async () => {
      const {view, fence, stored, writeElsewhere} = await mountEditor(sharedDb.db, 'a\r\nb')
      await act(() => writeElsewhere('newer'))
      expect(view.state.doc.toString()).toBe('newer')
      act(() => {
        view.dispatch({changes: {from: 5, insert: '!'}})
        flushEditorContent(view)
      })
      await act(fence)
      expect(stored()).toBe('newer!')
    })

    it('is adopted with the caret at the end', async () => {
      const {view, writeElsewhere} = await mountEditor(sharedDb.db, 'long enough')
      act(() => view.dispatch({selection: {anchor: 11}}))
      await act(() => writeElsewhere('a\r\nb'))
      expect(view.state.doc.toString()).toBe('a\nb')
      expect(view.state.selection.main.head).toBe(3)

      await act(() => writeElsewhere('newest'))
      expect(view.state.doc.toString()).toBe('newest')
    })
  })

  describe('the selection when stored text changes under it', () => {
    const selected = (view: EditorView) => {
      const {from, to} = view.state.selection.main
      return [view.state.sliceDoc(0, from), view.state.sliceDoc(from, to), view.state.sliceDoc(to)]
    }
    const select = (view: EditorView, anchor: number, head = anchor) =>
      act(() => view.dispatch({selection: {anchor, head}}))

    it('stays between the same words when text is written before it', async () => {
      const {view, writeElsewhere} = await mountEditor(sharedDb.db, 'one two')
      select(view, 4)
      await act(() => writeElsewhere('zero one two'))
      expect(selected(view)).toEqual(['zero one ', '', 'two'])
    })

    it('stays on the words that undo takes the emphasis off', async () => {
      const {repo, view, fence} = await mountEditor(sharedDb.db, 'make it bold now')
      select(view, 8, 12)
      act(() => {
        toggleMarkdownBold(view)
        flushEditorContent(view)
      })
      await act(fence)
      expect(selected(view)).toEqual(['make it **', 'bold', '** now'])
      await act(async () => { await repo.undo(ChangeScope.BlockDefault) })
      expect(selected(view)).toEqual(['make it ', 'bold', ' now'])
    })

    it('is a caret that can be typed at once the selected text is gone', async () => {
      const {view, writeElsewhere} = await mountEditor(sharedDb.db, 'wxyz')
      select(view, 1, 3)
      await act(() => writeElsewhere('AB'))
      expect(selected(view)).toEqual(['', '', 'AB'])
      act(() => view.dispatch(view.state.replaceSelection('!')))
      expect(view.state.doc.toString()).toBe('!AB')
    })
  })
})
