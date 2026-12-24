// @vitest-environment happy-dom
/** The rows of a panel stay the same elements while other panels come and go:
 *  replacing them would drop an open editor, a playing video, a loaded embed. */
import { Suspense } from 'react'
import { act, cleanup, render, screen, waitFor, within } from '@testing-library/react'
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from 'vitest'
import { ChangeScope, type User } from '@/data/api'
import { kernelDataExtension } from '@/data/kernelDataExtension'
import type { Repo } from '@/data/repo'
import { getLayoutSessionBlock, getUIStateBlock } from '@/data/stateBlocks'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { actionContextsFacet } from '@/extensions/core'
import { defaultRenderersExtension } from '@/extensions/defaultRenderers'
import { ActiveContextsProvider } from '@/shortcuts/ActiveContexts'
import { defaultActionContextConfigs } from '@/shortcuts/defaultContexts'
import { RepoContext } from '@/context/repo'
import { defaultEditorInteractionExtension } from '@/editor/defaultInteractions'
import { insertPanelRow } from '@/utils/panelLayoutProjection'
import { LayoutRenderer } from '@/components/renderer/LayoutRenderer'

const USER: User = {id: 'user-1', name: 'Alice'}
vi.mock('@/components/Login.tsx', () => ({useUser: () => USER}))

const WS = 'ws-second-panel'

let sharedDb: TestDb
let repo: Repo
let runtime: FacetRuntime
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => {
  // No observer: every lazy row mounts at once.
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: false, media: query, addEventListener: () => {}, removeEventListener: () => {},
    addListener: () => {}, removeListener: () => {}, onchange: null, dispatchEvent: () => false,
  }))
  await resetTestDb(sharedDb.db)
  repo = createTestRepo({db: sharedDb.db, user: USER}).repo
  runtime = resolveFacetRuntimeSync([
    kernelDataExtension,
    defaultRenderersExtension,
    defaultEditorInteractionExtension,
    defaultActionContextConfigs.map(config => actionContextsFacet.of(config, {source: 'test'})),
  ])
  repo.setFacetRuntime(runtime)
  repo.setActiveWorkspaceId(WS)
  await repo.tx(async tx => {
    for (const [id, parentId, orderKey] of [
      ['page-a', null, 'a0'], ['row', 'page-a', 'a0'], ['nested', 'row', 'a0'], ['page-b', null, 'a1'],
    ] as const) {
      await tx.create({id, workspaceId: WS, parentId, orderKey, content: `text of ${id}`})
    }
  }, {scope: ChangeScope.BlockDefault})
})
afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

it('keeps the rows of the first panel mounted when a second one opens and closes', async () => {
  const layout = await getLayoutSessionBlock(await getUIStateBlock(repo, WS, USER, {}), 'session')
  const first = await insertPanelRow(repo, layout, 'page-a')
  await act(async () => { render(
    <RepoContext value={repo}>
      <AppRuntimeContextProvider value={runtime}>
        <ActiveContextsProvider>
          <Suspense fallback={null}><LayoutRenderer block={layout}/></Suspense>
        </ActiveContextsProvider>
      </AppRuntimeContextProvider>
    </RepoContext>,
  ) })
  const rows = () => ['page-a', 'row', 'nested'].map(id =>
    document.querySelector(`[data-panel-id="${first}"] [data-block-shell][data-block-id="${id}"]`))
  await waitFor(() => expect(rows()).not.toContain(null))
  const before = rows()

  await act(async () => { await insertPanelRow(repo, layout, 'page-b') })
  await screen.findByText('text of page-b')
  const pane = within(document.querySelector<HTMLElement>(`[data-panel-id="${first}"]`)!)
  await pane.findByLabelText('Close panel')
  expect(pane.getByLabelText('Maximize panel')).toBeInTheDocument()
  rows().forEach((row, i) => expect(row).toBe(before[i]))

  await act(async () => { screen.getAllByLabelText('Close panel')[1]!.click() })
  await waitFor(() => expect(screen.queryByText('text of page-b')).toBeNull())
  await waitFor(() => expect(screen.queryByLabelText('Close panel')).toBeNull())
  rows().forEach((row, i) => expect(row).toBe(before[i]))
})
