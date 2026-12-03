// @vitest-environment happy-dom
/**
 * Pins that editor text survives the page going away: hiding the page flushes
 * every editor, each write is journaled until its text is stored, and the next
 * load settles what a dead page left behind without writing over newer text.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, DeletedConflictError, type User } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { registerPendingContentFlush } from '@/data/pendingEditorContent'
import {
  dropJournaledEditorText,
  journalEditorText,
  readPendingEditorJournal,
  replayPendingEditorJournal,
  writeJournaled,
  type JournaledEditorText,
  type PendingEditorText,
} from '@/data/pendingEditorJournal'

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}

const setVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => state})

const withoutTimestamp = ({blockId, workspaceId, userId, content, bases}: JournaledEditorText): PendingEditorText =>
  ({blockId, workspaceId, userId, content, bases})

/** The journal without its timestamps. */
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

  const editor = () => {
    let flushes = 0
    stops.push(registerPendingContentFlush(() => { flushes += 1 }))
    return {flushes: () => flushes}
  }

  const content = async (id: string) =>
    (await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])).content

  describe('the page going away', () => {
    it('flushes every editor on pagehide', () => {
      const first = editor()
      const second = editor()
      window.dispatchEvent(new Event('pagehide'))
      expect([first.flushes(), second.flushes()]).toEqual([1, 1])
    })

    it('flushes when the page is hidden, not when it shows again', () => {
      const mounted = editor()
      document.dispatchEvent(new Event('visibilitychange'))
      expect(mounted.flushes()).toBe(0)
      setVisibility('hidden')
      document.dispatchEvent(new Event('visibilitychange'))
      expect(mounted.flushes()).toBe(1)
    })

    it('does not flush an editor that has unmounted', () => {
      let flushes = 0
      registerPendingContentFlush(() => { flushes += 1 })()
      window.dispatchEvent(new Event('pagehide'))
      expect(flushes).toBe(0)
    })

    it('takes its page listeners down with the last editor', () => {
      const removed = vi.spyOn(window, 'removeEventListener')
      try {
        const first = registerPendingContentFlush(() => {})
        const second = registerPendingContentFlush(() => {})
        first()
        expect(removed).not.toHaveBeenCalledWith('pagehide', expect.any(Function))
        second()
        expect(removed).toHaveBeenCalledWith('pagehide', expect.any(Function))
      } finally {
        removed.mockRestore()
      }
    })
  })

  describe('a journaled write', () => {
    it('journals the text before the write starts, and drops it once stored', async () => {
      let journaledAtStart: PendingEditorText[] = []
      const refused = await writeJournaled(pendingText('stored typed'), async () => {
        journaledAtStart = journaled()
        await repo.mutate.setContent({id: 'b', content: 'stored typed'})
      })
      expect(refused).toBeNull()
      expect(journaledAtStart).toEqual([pendingText('stored typed')])
      expect(journaled()).toEqual([])
    })

    it('keeps the text journaled while the write is in flight', () => {
      void writeJournaled(pendingText('stored typed'), () => new Promise<void>(() => {}))
      expect(journaled()).toEqual([pendingText('stored typed')])
    })

    it('sets aside text a deleted block refuses, and hands it to the caller to drop', async () => {
      const refused = await writeJournaled(pendingText('stored typed'), () =>
        Promise.reject(new DeletedConflictError('b')))
      expect(refused && withoutTimestamp(refused)).toEqual(pendingText('stored typed'))
      expect(journaled()).toEqual([pendingText('stored typed')])
      dropJournaledEditorText(refused!)
      expect(journaled()).toEqual([])
    })

    it('keeps refused text when the same block refuses again', async () => {
      const refuse = () => Promise.reject(new DeletedConflictError('b'))
      await writeJournaled(pendingText('first try'), refuse)
      await writeJournaled(pendingText('second try'), refuse)
      expect(journaled().map(entry => entry.content).sort()).toEqual(['first try', 'second try'])
    })

    it('keeps the entry when the write fails otherwise', async () => {
      await expect(writeJournaled(pendingText('stored typed'), () => Promise.reject(new Error('disk'))))
        .rejects.toThrow('disk')
      expect(journaled()).toEqual([pendingText('stored typed')])
    })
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

  describe('settling it on the next load', () => {
    const replay = async (autoWrite = true) => {
      const handedBack: JournaledEditorText[] = []
      await replayPendingEditorJournal(repo, WS, entry => { handedBack.push(entry) }, {autoWrite})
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

    it('without leave to write, hands the text back and leaves the block alone', async () => {
      journalEditorText(pendingText('stored typed'))
      expect(await replay(false)).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('stored')
      expect(journaled()).toEqual([pendingText('stored typed')])
    })

    it('drops an entry its block already holds, with or without leave to write', async () => {
      await repo.mutate.setContent({id: 'b', content: 'stored typed'})
      journalEditorText(pendingText('stored typed'))
      expect(await replay(false)).toEqual([])
      expect(journaled()).toEqual([])
    })

    it('hands back text whose block changed meanwhile, and keeps it until it is dropped', async () => {
      await repo.mutate.setContent({id: 'b', content: 'edited elsewhere'})
      journalEditorText(pendingText('stored typed'))
      expect(await replay()).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('edited elsewhere')
      expect(journaled()).toEqual([pendingText('stored typed')])
    })

    it('keeps handed-back text through later writes to its block', async () => {
      journalEditorText(pendingText('recovered'))
      const [handedBack] = await (async () => {
        const entries: JournaledEditorText[] = []
        await replayPendingEditorJournal(repo, WS, entry => { entries.push(entry) }, {autoWrite: false})
        return entries
      })()
      await writeJournaled(pendingText('stored retyped'), () =>
        repo.mutate.setContent({id: 'b', content: 'stored retyped'}))
      expect(journaled()).toEqual([pendingText('recovered')])
      dropJournaledEditorText(handedBack)
      expect(journaled()).toEqual([])
    })

    it('never writes text it has handed back, even with leave to write', async () => {
      journalEditorText(pendingText('stored typed'))
      expect(await replay(false)).toEqual([pendingText('stored typed')])
      expect(await replay(true)).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('stored')
    })

    it('hands back text whose block was deleted', async () => {
      await repo.block('b').delete()
      journalEditorText(pendingText('stored typed'))
      expect(await replay()).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('stored')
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
