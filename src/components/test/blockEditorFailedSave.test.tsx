// @vitest-environment happy-dom
/** What becomes of typed text whose write failed: it stays in its editor and in
 *  the message, and never replaces text stored since. */
import { act, cleanup } from '@testing-library/react'
import { toast } from 'sonner'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ProcessorRejection } from '@/data/api'
import { readPendingEditorJournal } from '@/data/pendingEditorJournal'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { flushEditorContent } from '@/editor/contentFlush'
import { writeTextToClipboard } from '@/utils/copy'
import { BLOCK, ignoreSelectionChange, mountEditor, USER, type MountedEditor } from './blockEditorHarness'

vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))
vi.mock('@/utils/copy', async importOriginal => ({
  ...await importOriginal<typeof import('@/utils/copy')>(),
  writeTextToClipboard: vi.fn(async () => {}),
}))

describe('typed text that could not be saved', () => {
  let sharedDb: TestDb
  let stopIgnoring: () => void
  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    localStorage.clear()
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
  type Buttons = {action: {label: string; onClick: () => void}}

  it('is reported, and stays in its editor through a write from elsewhere', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')

    expect(shown()[0]).toContain('database or disk is full')
    await act(() => editor.writeElsewhere('elsewhere'))
    expect(editor.view.state.doc.toString()).toBe('first typed')
  })

  it('is not carried to the next editor, where one key would save it over newer text', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    await act(() => editor.writeElsewhere('newer'))
    act(() => editor.remount())
    expect(editor.view.state.doc.toString()).toBe('newer')

    await type(editor, '!')
    expect(editor.stored()).toBe('newer!')
    // That text does not hold the failed one, so its message stays.
    expect(toast.dismiss).not.toHaveBeenCalled()
  })

  it('is not saved over newer text by trying again', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.unmount())
    await act(() => editor.writeElsewhere('newer'))

    ;(shown()[1] as unknown as Buttons).action.onClick()
    await act(() => editor.fence())
    expect(editor.stored()).toBe('newer')
    expect(shown()[0]).toContain('has changed since')
    expect((shown()[1] as unknown as Buttons).action).toMatchObject({label: 'Copy text'})
  })

  it('is not saved over a write from elsewhere that was queued before trying again', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.unmount())

    const held = await editor.hold()
    const elsewhere = editor.writeElsewhere('newer')
    expect(editor.stored()).toBe('first')
    ;(shown()[1] as unknown as Buttons).action.onClick()
    await act(async () => { await held.release(); await elsewhere; await editor.fence() })
    expect(editor.stored()).toBe('newer')
    await vi.waitFor(() => expect(shown()[0]).toContain('has changed since'))
    expect((shown()[1] as unknown as Buttons).action).toMatchObject({label: 'Copy text'})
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

  it('is not saved behind newer typing whose own save is under way', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')

    const held = await editor.hold()
    act(() => {
      editor.view.dispatch({changes: {from: editor.view.state.doc.length, insert: ' more'}})
      flushEditorContent(editor.view)
    })
    ;(shown()[1] as unknown as Buttons).action.onClick()
    await act(async () => { await held.release(); await editor.fence() })
    expect(editor.stored()).toBe('first typed more')
  })

  it('is not saved ahead of typing in a later editor, which would drop it again', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.remount())
    act(() => { editor.view.dispatch({changes: {from: 0, insert: 'newer '}}) })

    ;(shown()[1] as unknown as Buttons).action.onClick()
    await act(async () => { flushEditorContent(editor.view); await editor.fence() })
    expect(editor.stored()).toBe('newer first')
    expect(toast.dismiss).not.toHaveBeenCalled()
    expect((shown()[1] as unknown as Buttons).action).toMatchObject({label: 'Copy text'})
  })

  it('is not written to a block deleted since', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
    act(() => editor.unmount())
    await act(() => editor.repo.mutate.delete({id: BLOCK}))

    ;(shown()[1] as unknown as Buttons).action.onClick()
    await vi.waitFor(() => expect(shown()[0]).toContain('has changed since'))
    const row = await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [BLOCK])
    expect(row.content).toBe('first')
  })

  it('is saved with the next text typed', async () => {
    const editor = await mountEditor(sharedDb.db, 'first')
    failNextSave(editor, new Error('database or disk is full'))
    await type(editor, ' typed')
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
    // The processor says the edit was reverted, so the next editor shows that.
    act(() => editor.remount())
    expect(editor.view.state.doc.toString()).toBe('first')
  })

  describe('is journaled, so that it outlives the page,', () => {
    const DISK_FULL = new Error('database or disk is full')
    const journaled = () => readPendingEditorJournal().map(entry => entry.content)
    type Message = Buttons & {cancel: Buttons['action']; onDismiss: () => void}
    const message = () => shown()[1] as unknown as Message

    const typeUnsettled = (editor: MountedEditor, text: string) => act(() => {
      editor.view.dispatch({changes: {from: editor.view.state.doc.length, insert: text}})
      flushEditorContent(editor.view)
    })
    const lastBases = () => readPendingEditorJournal().at(-1)!.bases

    it('with the texts it can be written over: the one stored, and the one being saved', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      const held = await editor.hold()
      typeUnsettled(editor, ' typed')
      expect(lastBases()).toEqual(['first'])
      typeUnsettled(editor, ' more')
      expect(lastBases()).toEqual(['first', 'first typed'])
      act(() => editor.remount())
      typeUnsettled(editor, '!')
      expect(lastBases()).toEqual(['first', 'first typed more'])
      await act(async () => { await held.release(); await editor.fence() })
      expect(editor.stored()).toBe('first typed more!')
      expect(journaled()).toEqual([])
    })

    it('with the stored text as it is stored, not as the editor holds it', async () => {
      const editor = await mountEditor(sharedDb.db, 'one\r\ntwo')
      const held = await editor.hold()
      typeUnsettled(editor, '!')
      expect(lastBases()).toEqual(['one\r\ntwo'])
      await act(async () => { await held.release(); await editor.fence() })
    })

    it('until the user closes the message', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      expect(journaled()).toEqual(['first typed'])
      message().onDismiss()
      expect(journaled()).toEqual([])
    })

    it('until the user has copied it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      vi.mocked(writeTextToClipboard).mockRejectedValueOnce(new Error('denied'))
      message().cancel.onClick()
      await vi.waitFor(() => expect(toast.error).toHaveBeenCalledTimes(2))
      expect(journaled()).toEqual(['first typed'])
      message().cancel.onClick()
      await vi.waitFor(() => expect(journaled()).toEqual([]))
      expect(writeTextToClipboard).toHaveBeenLastCalledWith('first typed')
    })

    it('until trying again saves it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      act(() => editor.unmount())
      message().action.onClick()
      expect(readPendingEditorJournal().at(-1)).toMatchObject({content: 'first typed', bases: ['first']})
      await vi.waitFor(() => expect(editor.stored()).toBe('first typed'))
      await vi.waitFor(() => expect(journaled()).toEqual([]))
    })

    it('until the next text typed is saved with it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      await type(editor, ' more')
      expect(journaled()).toEqual([])
    })

    it('until a later message holds it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' more')
      expect(journaled()).toEqual(['first typed more'])
    })

    it('past a message of another editor that replaces its own', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      act(() => editor.remount())
      failNextSave(editor, DISK_FULL)
      await type(editor, ' other')
      expect(journaled()).toEqual(['first typed', 'first other'])
    })

    it('past a try that newer typing puts off', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, DISK_FULL)
      await type(editor, ' typed')
      act(() => editor.remount())
      act(() => { editor.view.dispatch({changes: {from: 0, insert: 'newer '}}) })
      message().action.onClick()
      expect(journaled()).toEqual(['first typed'])
    })

    it('but not once a newer edit holds it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      let fail!: () => void
      vi.spyOn(editor.repo.block(BLOCK), 'setContent').mockImplementationOnce(() =>
        new Promise((_resolve, reject) => { fail = () => reject(DISK_FULL) }))
      await type(editor, ' typed')
      act(() => { editor.view.dispatch({changes: {from: 0, insert: 'more '}}) })
      expect(journaled()).toEqual(['first typed'])
      await act(async () => { fail() })
      expect(journaled()).toEqual([])
    })

    it('but not when a processor reverted it', async () => {
      const editor = await mountEditor(sharedDb.db, 'first')
      failNextSave(editor, new ProcessorRejection('name taken', 'test.rejected'))
      await type(editor, ' typed')
      expect(journaled()).toEqual([])
    })
  })
})
