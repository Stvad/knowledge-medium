// @vitest-environment happy-dom
/**
 * Pins that text an editor has not stored yet survives the page going away:
 * hiding journals it synchronously, and the next load writes it to its block
 * unless the block changed or went away meanwhile.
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
  readPendingEditorJournal,
  replayPendingEditorJournal,
} from '@/data/pendingEditorJournal'

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}

const setVisibility = (state: DocumentVisibilityState) =>
  Object.defineProperty(document, 'visibilityState', {configurable: true, get: () => state})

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
    }, {scope: ChangeScope.BlockDefault, description: 'journal fixture'})
  })

  afterEach(() => {
    for (const stop of stops.splice(0)) stop()
    setVisibility('visible')
    localStorage.clear()
  })

  const pendingText = (content: string, bases = ['stored']): PendingEditorText =>
    ({blockId: 'b', workspaceId: WS, userId: USER.id, content, bases})

  /** An editor whose write never settles, as when the page dies under it. */
  const dyingEditor = (pending: PendingEditorText | null) => {
    let flushes = 0
    stops.push(registerPendingEditorContent({
      flush: () => { flushes += 1; return new Promise<void>(() => {}) },
      pending: () => pending,
    }))
    return {flushes: () => flushes}
  }

  const content = async (id: string) =>
    (await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', [id])).content

  it('journals pending text on pagehide and starts its write', () => {
    const editor = dyingEditor(pendingText('stored typed'))
    window.dispatchEvent(new Event('pagehide'))
    expect(readPendingEditorJournal()).toEqual([pendingText('stored typed')])
    expect(editor.flushes()).toBe(1)
  })

  it('journals pending text when the page is hidden', () => {
    dyingEditor(pendingText('stored typed'))
    document.dispatchEvent(new Event('visibilitychange'))
    expect(readPendingEditorJournal()).toEqual([])
    setVisibility('hidden')
    document.dispatchEvent(new Event('visibilitychange'))
    expect(readPendingEditorJournal()).toEqual([pendingText('stored typed')])
  })

  it('drops the entry once its write lands', async () => {
    let land!: () => void
    stops.push(registerPendingEditorContent({
      flush: () => new Promise<void>(resolve => { land = resolve }),
      pending: () => pendingText('stored typed'),
    }))
    window.dispatchEvent(new Event('pagehide'))
    expect(readPendingEditorJournal()).toHaveLength(1)
    land()
    await vi.waitFor(() => expect(readPendingEditorJournal()).toEqual([]))
  })

  it('journals nothing for an editor with nothing pending', () => {
    const editor = dyingEditor(null)
    window.dispatchEvent(new Event('pagehide'))
    expect(readPendingEditorJournal()).toEqual([])
    expect(editor.flushes()).toBe(0)
  })

  it('journals nothing for an editor that has unmounted', () => {
    const stop = registerPendingEditorContent({flush: () => {}, pending: () => pendingText('stored typed')})
    stop()
    window.dispatchEvent(new Event('pagehide'))
    expect(readPendingEditorJournal()).toEqual([])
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

  describe('replay on the next load', () => {
    const journal = (...entries: PendingEditorText[]) => {
      for (const entry of entries) {
        const editor = registerPendingEditorContent({flush: () => new Promise<void>(() => {}), pending: () => entry})
        window.dispatchEvent(new Event('pagehide'))
        editor()
      }
    }

    it('writes the text over the content it was typed on', async () => {
      journal(pendingText('stored typed'))
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([])
      expect(await content('b')).toBe('stored typed')
      expect(readPendingEditorJournal()).toEqual([])
    })

    it('accepts the write the editor had in flight as a base', async () => {
      await repo.mutate.setContent({id: 'b', content: 'stored ty'})
      journal(pendingText('stored typed', ['stored', 'stored ty']))
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([])
      expect(await content('b')).toBe('stored typed')
    })

    it('leaves a block that already holds the text alone', async () => {
      await repo.mutate.setContent({id: 'b', content: 'stored typed'})
      journal(pendingText('stored typed'))
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([])
      expect(readPendingEditorJournal()).toEqual([])
    })

    it('hands back text whose block changed meanwhile, without overwriting it', async () => {
      await repo.mutate.setContent({id: 'b', content: 'edited elsewhere'})
      journal(pendingText('stored typed'))
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('edited elsewhere')
      expect(readPendingEditorJournal()).toEqual([])
    })

    it('hands back text whose block was deleted', async () => {
      await repo.block('b').delete()
      journal(pendingText('stored typed'))
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([pendingText('stored typed')])
      expect(await content('b')).toBe('stored')
    })

    it('keeps another user\'s entries for that user', async () => {
      const other = {...pendingText('theirs'), userId: 'user-2'}
      journal(other)
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([])
      expect(await content('b')).toBe('stored')
      expect(readPendingEditorJournal()).toEqual([other])
    })

    it('keeps another workspace\'s entries for that workspace', async () => {
      const other = {...pendingText('elsewhere'), workspaceId: 'ws-2'}
      journal(other)
      expect(await replayPendingEditorJournal(repo, WS)).toEqual([])
      expect(readPendingEditorJournal()).toEqual([other])
    })
  })
})
