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
import { ChangeScope, type User } from '@/data/api'
import type { Block } from '@/data/block'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { childIdsOf, createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { navigationVerb, type NavigationRequest } from '@/utils/navigation'
import { grabSoftKeyboard } from '@/utils/softKeyboardGrab'
import { showError } from '@/utils/toast'
import { allPanelRowsInLayoutOrder, insertPanelRow, layoutSessionRows } from '@/utils/panelLayoutProjection'
import { panelRenderScopeId } from '@/utils/renderScope'
import { dailyNoteBlockId, dailyNotesDataExtension } from '@/plugins/daily-notes'
import { QuickFind, quickFindPlugin } from '../index.ts'
import { quickFindToggle } from '../toggleStore.ts'
import { quickFindUIStateType } from '../recents.ts'

const WS = 'ws-1'
const ALICE: User = {id: 'user-alice', name: 'Alice'}
const NAME = 'Unwritten page'

vi.mock('@/components/Login.js', () => ({
  useUser: () => ALICE,
}))

vi.mock('@/utils/softKeyboardGrab.ts', () => ({grabSoftKeyboard: vi.fn()}))
vi.mock('@/utils/toast.ts', async importOriginal => ({...await importOriginal<object>(), showError: vi.fn()}))

let sharedDb: TestDb
let repo: Repo
let layoutSession: Block
let homeId: string

beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  await resetTestDb(sharedDb.db)
  let txSeq = Date.now()
  repo = createTestRepo({db: sharedDb.db, user: ALICE, newId: uuidv4, newTxSeq: () => ++txSeq, extensions: [quickFindPlugin, dailyNotesDataExtension]}).repo
  repo.setActiveWorkspaceId(WS)
  Object.defineProperty(Element.prototype, 'scrollIntoView', {configurable: true, value: () => {}})
  const root = await getUIStateBlock(repo, WS, ALICE, {})
  await getPluginUIStateBlock(repo, WS, ALICE, quickFindUIStateType)
  layoutSession = await getLayoutSessionBlock(root, repo.activeLayoutSessionId)
  homeId = await repo.mutate.createChild({parentId: root.id, content: 'Home'})
  const panelId = await insertPanelRow(repo, layoutSession, homeId)
  await layoutSession.set(activePanelIdProp, panelId)
})
afterEach(() => {
  vi.restoreAllMocks()
  vi.mocked(showError).mockClear()
  cleanup()
  quickFindToggle.set(false)
  repo.stopSyncObserver()
})

const searchFor = async (query: string) => {
  quickFindToggle.set(true)
  const app = () => <RepoContext value={repo}><QuickFind/></RepoContext>
  const {rerender} = render(app())
  fireEvent.change(await screen.findByRole('combobox'), {target: {value: query}})
  return {
    /** Another workspace opens while the dialog is up. The dialog hides until that
     *  workspace's UI-state block resolves, then is back as it was. */
    switchWorkspace: async () => {
      repo.setActiveWorkspaceId('ws-2')
      rerender(app())
      await screen.findByRole('combobox')
    },
  }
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

    const panel = await vi.waitFor(async () => {
      const pageId = await pageNamed(NAME)
      expect(pageId).toBeDefined()
      const rows = await layoutSessionRows(layoutSession).load()
      const found = allPanelRowsInLayoutOrder(layoutSession.id, rows).map(row => repo.block(row.id))
        .find(row => row.peekProperty(topLevelBlockIdProp) === pageId)
      expect(found?.peekProperty(isEditingProp)).toBe(true)
      return found!
    }, {timeout: 5_000})

    expect(quickFindToggle.isOpen()).toBe(false)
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

  it('keeps the dialog, and so the keyboard, until the page is on screen', async () => {
    const openDuringNavigation: boolean[] = []
    repo.setFacetRuntime(resolveFacetRuntimeSync([kernelDataExtension, quickFindPlugin, navigationVerb.impl(async () => {
      openDuringNavigation.push(quickFindToggle.isOpen())
      return null
    })]))
    await searchFor(NAME)
    fireEvent.click(await screen.findByRole('option', {name: `Create page “${NAME}”`}))

    await vi.waitFor(() => expect(quickFindToggle.isOpen()).toBe(false), {timeout: 5_000})
    expect(openDuringNavigation).toEqual([true])
  }, 15_000)

  it('says so and keeps the typed name when the page cannot be created', async () => {
    await searchFor(NAME)
    const option = await screen.findByRole('option', {name: `Create page “${NAME}”`})
    vi.spyOn(console, 'error').mockImplementationOnce(() => {})
    vi.spyOn(repo, 'tx').mockRejectedValueOnce(new Error('disk full'))
    fireEvent.click(option)

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith(`Could not create “${NAME}”`))
    expect(screen.getByRole('combobox')).toHaveValue(NAME)
  })

  it('leaves a panel alone that a navigation decorator pointed elsewhere', async () => {
    const opened = vi.fn(async (request: NavigationRequest) => {
      await layoutSession.repo.tx(async () => {}, {scope: ChangeScope.UiEphemeral})
      return {panelId: layoutSession.id, blockId: homeId, workspaceId: request.input.workspaceId!}
    })
    repo.setFacetRuntime(resolveFacetRuntimeSync([kernelDataExtension, quickFindPlugin, navigationVerb.impl(opened)]))
    await searchFor(NAME)
    fireEvent.click(await screen.findByRole('option', {name: `Create page “${NAME}”`}))

    await vi.waitFor(() => expect(opened).toHaveBeenCalled(), {timeout: 5_000})
    await opened.mock.results[0].value
    await repo.tx(async () => {}, {scope: ChangeScope.UiEphemeral})
    expect(layoutSession.peekProperty(isEditingProp)).toBeFalsy()
  }, 15_000)

  it('leaves focus where the keyboard is held for the new line', async () => {
    const held = document.createElement('input')
    document.body.append(held)
    vi.mocked(grabSoftKeyboard).mockImplementationOnce(() => held.focus())
    await searchFor(NAME)
    fireEvent.click(await screen.findByRole('option', {name: `Create page “${NAME}”`}))

    await vi.waitFor(() => expect(quickFindToggle.isOpen()).toBe(false), {timeout: 5_000})
    // Radix's dialog settles focus a timer after it unmounts.
    await new Promise(resolve => { setTimeout(resolve) })
    expect(document.activeElement).toBe(held)
    held.remove()
    // The last write of the gesture: one still pending at teardown would land in the next test's database.
    await vi.waitFor(() => {
      const panel = repo.block(layoutSession.peekProperty(activePanelIdProp)!)
      expect(panel.peekProperty(isEditingProp)).toBe(true)
    }, {timeout: 5_000})
  }, 15_000)

  it('writes nothing to a workspace opened behind the dialog, and says so', async () => {
    const {switchWorkspace} = await searchFor(NAME)
    const option = await screen.findByRole('option', {name: `Create page “${NAME}”`})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await switchWorkspace()
    fireEvent.click(option)

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringContaining('switched workspaces')))
    expect(await pageNamed(NAME)).toBeUndefined()
    // Still open: going back to the first workspace makes the same choice work.
    expect(await screen.findByRole('combobox')).toHaveValue(NAME)
  })

  it('makes no daily note in a workspace opened behind the dialog, and says so', async () => {
    const {switchWorkspace} = await searchFor('2026-04-28')
    const option = await screen.findByRole('option')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    await switchWorkspace()
    fireEvent.click(option)

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringContaining('switched workspaces')))
    for (const workspaceId of [WS, 'ws-2']) expect(await repo.load(dailyNoteBlockId(workspaceId, '2026-04-28'))).toBeNull()
  })

  it('does not open its workspace\'s result in one opened behind the dialog, and says so', async () => {
    const navigated = vi.fn(async () => null)
    repo.setFacetRuntime(resolveFacetRuntimeSync([kernelDataExtension, quickFindPlugin, navigationVerb.impl(navigated)]))
    await repo.tx(tx => tx.create({id: 'found', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'Findable'}),
      {scope: ChangeScope.BlockDefault})
    const {switchWorkspace} = await searchFor('Findable')
    const option = await vi.waitFor(() => {
      const row = screen.getAllByRole('option').find(({dataset}) => dataset.value === 'block:found')
      expect(row).toBeDefined()
      return row!
    })
    await switchWorkspace()
    fireEvent.click(option)

    await vi.waitFor(() => expect(showError).toHaveBeenCalledWith(expect.stringContaining('switched workspaces')))
    expect(navigated).not.toHaveBeenCalled()
  })

  it('is not offered in a read-only workspace', async () => {
    repo.setReadOnly(true)
    await searchFor(NAME)
    await screen.findByText('No results.')
    expect(screen.queryByRole('option')).toBeNull()
  })
})
