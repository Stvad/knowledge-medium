// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import {
  editorFocusRequestProp,
  editorSelection,
  focusedBlockLocationProp,
  isEditingProp,
} from '@/data/properties.js'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { childIdsOf, createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import { ensureEditableVideoNoteChild } from '../notes.ts'

const WS = 'ws-1'

describe('video note child seeding (gesture-side only)', () => {
  let sharedDb: TestDb
  let repo: Repo

  const setup = async ({readOnly = false, videoChildren = [] as string[]} = {}) => {
    await resetTestDb(sharedDb.db)
    repo = createTestRepo({
      db: sharedDb.db,
      user: {id: 'user-1'},
      startSyncObserver: false,
    }).repo
    repo.setActiveWorkspaceId(WS)
    await repo.tx(async tx => {
      await tx.create({id: 'video-1', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'video'})
      await tx.create({id: 'ui-state', workspaceId: WS, parentId: null, orderKey: 'a1', content: ''})
      for (const [index, id] of videoChildren.entries()) {
        await tx.create({id, workspaceId: WS, parentId: 'video-1', orderKey: `b${index}`, content: id})
      }
    }, {scope: ChangeScope.BlockDefault, description: 'seed video note fixture'})
    await repo.load('video-1')
    await repo.load('ui-state')
    repo.setReadOnly(readOnly)
  }

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => { await setup() })

  it('creates and focuses an editable first note in the current render scope', async () => {
    const newId = await ensureEditableVideoNoteChild(
      repo.block('video-1'), repo.block('ui-state'), 'embed:source:video-1:0')

    expect(await childIdsOf(repo, 'video-1')).toEqual([newId])
    const ui = repo.block('ui-state')
    expect(ui.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: newId,
      renderScopeId: 'embed:source:video-1:0',
    })
    expect(ui.peekProperty(editorSelection)).toEqual({blockId: newId, start: 0})
    expect(ui.peekProperty(isEditingProp)).toBe(true)
    // `requestEditorFocus` does not await its write.
    await vi.waitFor(() => expect(ui.peekProperty(editorFocusRequestProp)).toBe(1))
  })

  it('does not create a new note when the video already has children', async () => {
    await setup({videoChildren: ['existing-note']})

    expect(await ensureEditableVideoNoteChild(repo.block('video-1'), repo.block('ui-state'))).toBeNull()

    expect(await childIdsOf(repo, 'video-1')).toEqual(['existing-note'])
    expect(repo.block('ui-state').peekProperty(focusedBlockLocationProp)).toBeUndefined()
  })

  it('does not create an editable note in read-only workspaces', async () => {
    await setup({readOnly: true})

    expect(await ensureEditableVideoNoteChild(repo.block('video-1'), repo.block('ui-state'))).toBeNull()

    expect(await childIdsOf(repo, 'video-1')).toEqual([])
    expect(repo.block('ui-state').peekProperty(focusedBlockLocationProp)).toBeUndefined()
  })

  it('does not add a second note when one lands between the emptiness check and the create', async () => {
    // A sync arrival or another tab: written raw, so no processor touches it,
    // and landing AFTER the early check read the video as childless — only a
    // re-check inside the creating tx can see it.
    const handle = repo.query.childIds({id: 'video-1', propertyChildren: 'none'})
    const load = handle.load.bind(handle)
    let raced = false
    handle.load = async () => {
      const ids = await load()
      if (!raced) {
        raced = true
        await sharedDb.db.writeTransaction(async tx => {
          await tx.execute(
            `INSERT INTO blocks (id, workspace_id, parent_id, order_key, content, properties_json,
               created_at, updated_at, user_updated_at, created_by, updated_by, deleted)
             VALUES ('late-note', 'ws-1', 'video-1', 'a0', 'arrived late', '{}', 0, 0, 0, 'u', 'u', 0)`,
          )
        })
      }
      return ids
    }

    expect(await ensureEditableVideoNoteChild(repo.block('video-1'), repo.block('ui-state'))).toBeNull()

    expect(raced).toBe(true)
    // Raw SQL: the raw write above fires no invalidation, so a query handle
    // would still serve the pre-race list.
    const children = await sharedDb.db.getAll<{id: string}>(
      'SELECT id FROM blocks WHERE parent_id = ? AND deleted = 0', ['video-1'])
    expect(children).toEqual([{id: 'late-note'}])
    expect(repo.block('ui-state').peekProperty(focusedBlockLocationProp)).toBeUndefined()
  })
})
