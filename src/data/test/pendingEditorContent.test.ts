// @vitest-environment happy-dom
/**
 * Pins that text an editor has not stored yet survives the page going away:
 * hiding journals it synchronously, and the next load writes it to its block,
 * or hands it to the user when writing it could overwrite newer text.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, type User } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import {
  registerPendingEditorContent,
  type PendingEditorText,
} from '@/data/pendingEditorContent'
import {
  dropJournaledEditorText,
  journalEditorText,
  readPendingEditorJournal,
  replayPendingEditorJournal,
  type JournaledEditorText,
} from '@/data/pendingEditorJournal'

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}
const MINUTE = 60_000

const setVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => state})

/** The journal without its timestamps. */
const withoutTimestamp = ({blockId, workspaceId, userId, content, bases}: JournaledEditorText): PendingEditorText =>
  ({blockId, workspaceId, userId, content, bases})

const journaled = (): PendingEditorText[] => readPendingEditorJournal().map(withoutTimestamp)

describe('pending editor text across the page going away', () => {
  let sharedDb: TestDb
  let repo: Repo
  const stops: Array<() => void> = []

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    localStorage.clear()
    repo = createTestRepo({db: sharedDb.db, user: USER}).repo
    repo.setActiveWorkspaceId(WS)
    await repo.tx(async tx => {
      await tx.create({id: 'page', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Page'})
      await tx.create({id: 'b', workspaceId: WS, parentId: 'page', orderKey: 'a0', content: 'stored'})
      await tx.create({id: 'c', workspaceId: WS, parentId: 'page', orderKey: 'a1', content: 'stored'})
    }, {scope: ChangeScope.BlockDefault, description: 'journal fixture'})
  })

  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    setVisibility('visible')
    localStorage.clear()
  })

  const pendingText = (content: string, bases = ['stored'], blockId = 'b'): PendingEditorText =>
    ({blockId, workspaceId: WS, userId: USER.id, content, bases})

  /** An editor whose write settles only when the test says so. */
  const editorWith = (pending: PendingEditorText | null) => {
    let flushes = 0
    let settle!: (stored: boolean) => void
    stops.push(registerPendingEditorContent({
      flush: () => {
        flushes += 1
        return new Promise<boolean>(resolve => { settle = resolve })
      },
      pending: () => pending,
    }))
    return {flushes: () => flushes, settle: (stored: boolean) => settle(stored)}
  }

  const content = async (id: string) =>
    (await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])).content

  it('journals pending text on pagehide and starts its write', () => {
    const editor = editorWith(pendingText('stored typed'))
    window.dispatchEvent(new Event('pagehide'))
    expect(journaled()).toEqual([pendingText('stored typed')])
    expect(editor.flushes()).toBe(1)
  })

  it('journals pending text when the page is hidden', () => {
    editorWith(pendingText('stored typed'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(journaled()).toEqual([])
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(journaled()).toEqual([pendingText('stored typed')])
  })

  it('drops the entry once its text is stored', async () => {
    const editor = editorWith(pendingText('stored typed'))
    window.dispatchEvent(new Event('pagehide'))
    editor.settle(true)
    await vi.waitFor(() => expect(journaled()).toEqual([]))
  })

  it('keeps the entry when its write refuses the text', async () => {
    const editor = editorWith(pendingText('stored typed'))
    window.dispatchEvent(new Event('pagehide'))
    editor.settle(false)
    await Promise.resolve()
    await Promise.resolve()
    expect(journaled()).toEqual([pendingText('stored typed')])
  })

  it('journals nothing for an editor with nothing pending', () => {
    const editor = editorWith(null)
    window.dispatchEvent(new Event('pagehide'))
    expect(journaled()).toEqual([])
    expect(editor.flushes()).toBe(0)
  })

  it('journals nothing for an editor that has unmounted', () => {
    const stop = registerPendingEditorContent({flush: () => {}, pending: () => pendingText('stored typed')})
    stop()
    window.dispatchEvent(new Event('pagehide'))
    expect(journaled()).toEqual([])
  })

  it('takes its page listeners down with the last editor', () => {
    const removed = vi.spyOn(window, 'removeEventListener')
    try {
      const first = registerPendingEditorContent({flush: () => {}, pending: () => null})
      const second = registerPendingEditorContent({flush: () => {}, pending: () => null})
      first()
      expect(removed).not.toHaveBeenCalledWith('pagehide', expect.any(Function))
      second()
      expect(removed).toHaveBeenCalledWith('pagehide', expect.any(Function))
    } finally {
      removed.mockRestore()
    }
  })

  describe('the journal', () => {
    it('keeps each block\'s entry apart, so dropping one leaves the others', () => {
      journalEditorText(pendingText('b typed'))
      journalEditorText(pendingText('c typed', ['stored'], 'c'))
      dropJournaledEditorText(pendingText('b typed'))
      expect(journaled()).toEqual([pendingText('c typed', ['stored'], 'c')])
    })

    it('keeps newer text for a block when an older entry for it is dropped', () => {
      journalEditorText(pendingText('stored typed'))
      journalEditorText(pendingText('stored typed more'))
      dropJournaledEditorText(pendingText('stored typed'))
      expect(journaled()).toEqual([pendingText('stored typed more')])
    })
  })

  describe('replay on the next load', () => {
    const replay = async (now?: number) => {
      const handedBack: JournaledEditorText[] = []
      await replayPendingEditorJournal(repo, WS, entry => { handedBack.push(entry) }, now)
      return handedBack.map(withoutTimestamp)
    }

    it('writes the text over the content it was typed on, outside undo', async () => {
      journalEditorText(pendingText('stored typed'))
      const undoTop = repo.undoManager.peekUndo(ChangeScope.BlockDefault)
      expect(await replay()).toEqual([])
      expect(await content('b')).toBe('stored typed')
      expect(journaled()).toEqual([])
      expect(repo.undoManager.peekUndo(ChangeScope.BlockDefault)).toBe(undoTop)
    })

    it('accepts the write the editor had in flight as a base', async () => {
      await repo.mutate.setContent({id: 'b', content: 'stored ty'})
      journalEditorText(pendingText('stored typed', ['stored', 'stored ty']))
      expect(await replay()).toEqual([])
      expect(await content('b')).toBe('stored typed')
    })

    it('drops an entry its block already holds, however old', async () => {
      await repo.mutate.setContent({id: 'b', content: 'stored typed'})
      journalEditorText(pendingText('stored typed'), 0)
      expect(await replay(60 * MINUTE)).toEqual([])
      expect(journaled()).toEqual([])
    })

    it('hands back text whose block changed meanwhile, and keeps it until it is dropped', async () => {
      await repo.mutate.setContent({id: 'b', content: 'edited elsewhere'})
      journalEditorText(pendingText('stored typed'))
      expect(await replay()).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('edited elsewhere')
      expect(journaled()).toEqual([pendingText('stored typed')])
    })

    it('hands back text whose block was deleted', async () => {
      await repo.block('b').delete()
      journalEditorText(pendingText('stored typed'))
      expect(await replay()).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('stored')
    })

    it('hands back old text instead of writing it, since sync may not have brought newer text yet', async () => {
      journalEditorText(pendingText('stored typed'), 0)
      expect(await replay(4 * MINUTE)).toEqual([])
      expect(await content('b')).toBe('stored typed')

      journalEditorText(pendingText('stored typed', ['stored'], 'c'), 0)
      expect(await replay(6 * MINUTE)).toEqual([pendingText('stored typed', ['stored'], 'c')])
      expect(await content('c')).toBe('stored')
    })

    it('hands back an entry whose write fails, and goes on with the rest', async () => {
      journalEditorText(pendingText('b typed'))
      journalEditorText(pendingText('c typed', ['stored'], 'c'))
      const tx = repo.tx.bind(repo)
      const fails = vi.spyOn(repo, 'tx')
        .mockImplementationOnce(() => Promise.reject(new Error('write failed')))
        .mockImplementation(tx)
      try {
        const handedBack = await replay()
        expect(handedBack).toHaveLength(1)
        const [failed] = handedBack
        const other = failed.blockId === 'b' ? 'c' : 'b'
        expect(await content(other)).toBe(`${other} typed`)
        expect(journaled()).toEqual([failed])
      } finally {
        fails.mockRestore()
      }
    })

    it('keeps another user\'s entries for that user', async () => {
      const other = {...pendingText('theirs'), userId: 'user-2'}
      journalEditorText(other)
      expect(await replay()).toEqual([])
      expect(await content('b')).toBe('stored')
      expect(journaled()).toEqual([other])
    })

    it('keeps another workspace\'s entries for that workspace', async () => {
      const other = {...pendingText('elsewhere'), workspaceId: 'ws-2'}
      journalEditorText(other)
      expect(await replay()).toEqual([])
      expect(journaled()).toEqual([other])
    })
  })
})
