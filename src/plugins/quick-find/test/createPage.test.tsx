// @vitest-environment happy-dom
import { cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { v4 as uuidv4 } from 'uuid'
import { RepoContext } from '@/context/repo.tsx'
import {
  activePanelIdProp,
  isEditingProp,
  peekFocusedBlockLocation,
  topLevelBlockIdProp,
} from '@/data/properties'
import { getLayoutSessionBlock, getPluginUIStateBlock, getUIStateBlock } from '@/data/stateBlocks.ts'
import type { User } from '@/data/api'
import type { Block } from '@/data/block'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { childIdsOf, createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { allPanelRowsInLayoutOrder, insertPanelRow, layoutSessionRows } from '@/utils/panelLayoutProjection'
import { panelRenderScopeId } from '@/utils/renderScope'
import { QuickFind, quickFindPlugin } from '../index.ts'
import { quickFindToggle } from '../toggleStore.ts'
import { quickFindUIStateType } from '../recents.ts'

const WS = 'ws-1'
const ALICE: User = {id: 'user-alice', name: 'Alice'}
const NAME = 'Unwritten page'

vi.mock('@/components/Login.js', () => ({
  useUser: () => ALICE,
}))

let sharedDb: TestDb
let repo: Repo
let layoutSession: Block

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  let txSeq = Date.now()
  repo = createTestRepo({db: sharedDb.db, user: ALICE, newId: uuidv4, newTxSeq: () => ++txSeq, extensions: [quickFindPlugin]}).repo
  repo.setActiveWorkspaceId(WS)
  Object.defineProperty(Element.prototype, 'scrollIntoView', {configurable: true, value: () => {}})
  const root = await getUIStateBlock(repo, WS, ALICE, {})
  await getPluginUIStateBlock(repo, WS, ALICE, quickFindUIStateType)
  layoutSession = await getLayoutSessionBlock(root, repo.activeLayoutSessionId)
  const homeId = await repo.mutate.createChild({parentId: root.id, content: 'Home'})
  const panelId = await insertPanelRow(repo, layoutSession, homeId)
  await layoutSession.set(activePanelIdProp, panelId)
})
afterEach(() => {
  cleanup()
  quickFindToggle.set(false)
  repo.stopSyncObserver()
})

const searchFor = async (query: string) => {
  quickFindToggle.set(true)
  render(<RepoContext value={repo}><QuickFind/></RepoContext>)
  fireEvent.change(await screen.findByRole('combobox'), {target: {value: query}})
}

const pageNamed = async (name: string) =>
  (await sharedDb.db.getAll<{id: string}>('SELECT id FROM blocks WHERE content = ? AND deleted = 0', [name]))[0]?.id

describe('creating a page from quick find', () => {
  it.each([
    ['the main panel', {}],
    ['a stacked panel', {shiftKey: true}],
  ])('opens it in %s, editing its first line', async (_where, modifiers) => {
    await searchFor(NAME)
    fireEvent.click(await screen.findByRole('option', {name: `Create page “${NAME}”`}), modifiers)
    expect(quickFindToggle.isOpen()).toBe(false)

    const panel = await vi.waitFor(async () => {
      const pageId = await pageNamed(NAME)
      expect(pageId).toBeDefined()
      const rows = await layoutSessionRows(layoutSession).load()
      const found = allPanelRowsInLayoutOrder(layoutSession.id, rows).map(row => repo.block(row.id))
        .find(row => row.peekProperty(topLevelBlockIdProp) === pageId)
      expect(found?.peekProperty(isEditingProp)).toBe(true)
      return found!
    }, {timeout: 5_000})

    const pageId = panel.peekProperty(topLevelBlockIdProp)!
    const lines = await childIdsOf(repo, pageId)
    expect(lines).toHaveLength(1)
    expect(peekFocusedBlockLocation(panel)).toEqual({
      blockId: lines[0],
      renderScopeId: panelRenderScopeId(panel.id, pageId),
    })

    await repo.undo()
    expect(await pageNamed(NAME)).toBeUndefined()
  }, 15_000)

  it('is not offered in a read-only workspace', async () => {
    repo.setReadOnly(true)
    await searchFor(NAME)
    await screen.findByText('No results.')
    expect(screen.queryByRole('option')).toBeNull()
  })
})
