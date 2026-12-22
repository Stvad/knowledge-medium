// @vitest-environment node
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope } from '@/data/api'
import {
  focusedBlockLocationProp,
  isEditingProp,
  selectionStateProp,
} from '@/data/properties.js'
import { hasBlockSelection } from '@/data/stateBlocks'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { childIdsOf, createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import { startFirstLine } from '../startFirstLine.ts'

const WS = 'ws-1'

describe('startFirstLine', () => {
  let sharedDb: TestDb
  let repo: Repo

  const setup = async ({readOnly = false, children = [] as string[]} = {}) => {
    await resetTestDb(sharedDb.db)
    repo = createTestRepo({
      db: sharedDb.db,
      user: {id: 'user-1'},
      startSyncObserver: false,
    }).repo
    repo.setActiveWorkspaceId(WS)
    await repo.tx(async tx => {
      await tx.create({id: 'page-1', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'page'})
      await tx.create({id: 'ui-state', workspaceId: WS, parentId: null, orderKey: 'a1', content: ''})
      for (const [index, id] of children.entries()) {
        await tx.create({id, workspaceId: WS, parentId: 'page-1', orderKey: `b${index}`, content: id})
      }
    }, {scope: ChangeScope.BlockDefault, description: 'first line fixture'})
    await repo.load('page-1')
    await repo.load('ui-state')
    repo.setReadOnly(readOnly)
  }

  beforeAll(async () => { sharedDb = await createTestDb() })
  afterAll(async () => { await sharedDb.cleanup() })
  beforeEach(async () => { await setup() })

  it('creates and edits a first line in the current render scope', async () => {
    const newId = await startFirstLine(
      repo.block('page-1'), repo.block('ui-state'), 'embed:source:page-1:0')

    expect(await childIdsOf(repo, 'page-1')).toEqual([newId])
    const ui = repo.block('ui-state')
    expect(ui.peekProperty(focusedBlockLocationProp)).toEqual({
      blockId: newId,
      renderScopeId: 'embed:source:page-1:0',
    })
    expect(ui.peekProperty(isEditingProp)).toBe(true)
  })

  it('leaves no focus request behind, which would move the caret of whoever is already typing', async () => {
    const write = vi.spyOn(repo.block('ui-state'), 'set')
    await startFirstLine(repo.block('page-1'), repo.block('ui-state'))

    expect(repo.block('ui-state').peekProperty(isEditingProp)).toBe(true)
    expect(write).not.toHaveBeenCalled()
  })

  it('creates nothing when there are already children', async () => {
    await setup({children: ['existing-line']})

    expect(await startFirstLine(repo.block('page-1'), repo.block('ui-state'))).toBeNull()

    expect(await childIdsOf(repo, 'page-1')).toEqual(['existing-line'])
    expect(repo.block('ui-state').peekProperty(focusedBlockLocationProp)).toBeUndefined()
  })

  it('creates nothing under a page deleted meanwhile', async () => {
    await repo.tx(tx => tx.delete('page-1'), {scope: ChangeScope.BlockDefault})

    expect(await startFirstLine(repo.block('page-1'), repo.block('ui-state'))).toBeNull()

    expect(await childIdsOf(repo, 'page-1')).toEqual([])
  })

  it('leaves multi-select, so keys reach the new line', async () => {
    const ui = repo.block('ui-state')
    await ui.set(selectionStateProp, {selectedBlockIds: ['page-1'], anchorBlockId: 'page-1'})

    await startFirstLine(repo.block('page-1'), ui)

    expect(hasBlockSelection(ui)).toBe(false)
  })

  it('creates nothing in a read-only workspace', async () => {
    await setup({readOnly: true})

    expect(await startFirstLine(repo.block('page-1'), repo.block('ui-state'))).toBeNull()

    expect(await childIdsOf(repo, 'page-1')).toEqual([])
    expect(repo.block('ui-state').peekProperty(focusedBlockLocationProp)).toBeUndefined()
  })

  it('creates one line when called twice at once', async () => {
    const created = await Promise.all([
      startFirstLine(repo.block('page-1'), repo.block('ui-state')),
      startFirstLine(repo.block('page-1'), repo.block('ui-state')),
    ])

    const [line] = created.filter(id => id !== null)
    expect(created.filter(id => id !== null)).toHaveLength(1)
    expect(await childIdsOf(repo, 'page-1')).toEqual([line])
  })
})
