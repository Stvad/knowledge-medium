// @vitest-environment happy-dom
/**
 * Pins that a load writes journaled editor text back only without remote sync:
 * with sync, the local block may predate another device's newer text.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, type User } from '@/data/api'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { journalEditorText, readPendingEditorJournal } from '@/data/pendingEditorJournal'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { pendingEditorJournalReplayEffect } from '../pendingEditorJournalReplay'

const sync = vi.hoisted(() => ({active: false}))
vi.mock('@/data/repoProvider', () => ({isRemoteSyncActive: () => sync.active}))
const shown = vi.hoisted(() => [] as string[])
vi.mock('@/components/unsavedEditorText', () => ({
  showUnsavedEditorText: (text: string) => { shown.push(text) },
}))

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}

describe('settling journaled editor text on load', () => {
  let sharedDb: TestDb
  let repo: Repo

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })

  beforeEach(async () => {
    await resetTestDb(sharedDb.db)
    localStorage.clear()
    shown.length = 0
    repo = createTestRepo({db: sharedDb.db, user: USER}).repo
    repo.setActiveWorkspaceId(WS)
    await repo.tx(
      tx => tx.create({id: 'b', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'stored'}),
      {scope: ChangeScope.BlockDefault, description: 'fixture'},
    )
    journalEditorText({blockId: 'b', workspaceId: WS, userId: USER.id, content: 'stored typed', bases: ['stored']})
  })

  afterEach(() => { localStorage.clear() })

  const load = () => pendingEditorJournalReplayEffect.start({
    repo, workspaceId: WS, safeMode: false, runtime: resolveFacetRuntimeSync([]),
  })
  const content = async () =>
    (await sharedDb.db.get<{content: string}>('SELECT content FROM blocks WHERE id = ?', ['b'])).content

  it('writes the text back without remote sync', async () => {
    sync.active = false
    await load()
    expect(await content()).toBe('stored typed')
    expect(shown).toEqual([])
  })

  it('shows the text instead of writing it with remote sync', async () => {
    sync.active = true
    await load()
    expect(await content()).toBe('stored')
    expect(shown).toEqual(['stored typed'])
    expect(readPendingEditorJournal()).toHaveLength(1)
  })
})
