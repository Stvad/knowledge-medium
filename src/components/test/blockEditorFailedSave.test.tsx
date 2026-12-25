// @vitest-environment happy-dom
/** What becomes of typed text whose write failed: the user is told, and it stays
 *  in the editor and in the next one opened on the block. */
import { act, cleanup } from '@testing-library/react'
import { toast } from 'sonner'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessorRejection } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { flushEditorContent } from '@/editor/contentFlush'
import { BLOCK, ignoreSelectionChange, mountEditor, USER, type MountedEditor } from './blockEditorHarness'

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

describe('typed text that could not be saved', () => {
  let sharedDb: TestDb
  let stopIgnoring: () => void
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    stopIgnoring = ignoreSelectionChange()
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(toast, 'error').mockReturnValue(1)
    vi.spyOn(toast, 'dismiss').mockReturnValue(1)
  })
  afterEach(() => {
    cleanup()
    stopIgnoring()
    vi.restoreAllMocks()
  })

  const type = (editor: MountedEditor, text: string) => act(async () => {
    editor.view.dispatch({changes: {from: editor.view.state.doc.length, insert: text}})
    flushEditorContent(editor.view)
    await editor.fence()
  })
  const failNextSave = (editor: MountedEditor, error: Error) =>
    vi.spyOn(editor.repo.block(BLOCK), 'setContent').mockRejectedValueOnce(error)
  const shown = () => vi.mocked(toast.error).mock.lastCall!
  type Buttons = {action: {onClick: () => void}; cancel: {onClick: () => void}}

  it('is reported, and stays through a write from elsewhere and a new editor', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')

    expect(shown()[0]).toContain('database or disk is full')
    await act(() => editor.writeElsewhere('elsewhere'))
    expect(editor.view.state.doc.toString()).toBe('first typed')
    act(() => editor.remount())
    expect(editor.view.state.doc.toString()).toBe('first typed')
    // Shown, not saved: the store has moved on since, and only the user can choose.
    expect(editor.stored()).toBe('elsewhere')
    expect(toast.error).toHaveBeenCalledTimes(2)
  })

  it('is saved by trying again, after which the message goes', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.unmount())
    expect(editor.stored()).toBe('first')

    ;(shown()[1] as unknown as Buttons).action.onClick()
    await vi.waitFor(() => expect(editor.stored()).toBe('first typed'))
    await vi.waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith((shown()[1] as {id: string}).id))
  })

  it('is saved with the next text typed', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.remount())
    await type(editor, ' more')
    expect(editor.stored()).toBe('first typed more')
    expect(toast.dismiss).toHaveBeenCalled()
  })

  it('says nothing for a write superseded by a newer one that is still to come', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    let fail!: () => void
    vi.spyOn(editor.repo.block(BLOCK), 'setContent').mockImplementationOnce(() =>
      new Promise((_resolve, reject) => { fail = () => reject(new Error('busy')) }))
    await type(editor, ' typed')
    act(() => { editor.view.dispatch({changes: {from: 0, insert: 'more '}}) })
    await act(async () => { fail() })
    await type(editor, '!')
    expect(editor.stored()).toBe('more first typed!')
    expect(toast.error).not.toHaveBeenCalled()
  })

  it('leaves a rejection to the toast its own processor shows', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new ProcessorRejection('name taken', 'test.rejected'))
    await type(editor, ' typed')
    expect(toast.error).not.toHaveBeenCalled()
    act(() => editor.remount())
    expect(editor.view.state.doc.toString()).toBe('first typed')
  })
})
