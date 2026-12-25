// @vitest-environment happy-dom
/**
 * The real shell over rows whose stored values have the wrong shape, as another
 * member's raw write leaves them: one bad row costs at most itself.
 */
import { Suspense } from 'react'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { cleanup, render, type RenderResult } from '@testing-library/react'
import { ErrorBoundary } from 'react-error-boundary'
import { PowerSyncContext } from '@powersync/react'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'
import { ChangeScope } from '@/data/api'
import { blockRenderersFacet } from '@/extensions/core'
import { staticAppExtensions } from '@/extensions/staticAppExtensions'
import { staticDataExtensions } from '@/extensions/staticDataExtensions'
import { resolveFacetRuntimeSync } from '@/facets/facet.js'
import { resolveAppRuntimeSync } from '@/facets/resolveAppRuntime'
import { bootstrapWorkspace } from '@/bootstrap/workspaceBootstrap'
import { RepoContext } from '@/context/repo'
import { BlockContextProvider } from '@/context/block'
import { LayoutRootContext } from '@/components/renderer/layoutRootContext'
import { AppRuntimeProvider } from '@/extensions/AppRuntimeProvider'
import { BlockComponent } from '@/components/BlockComponent'
import { CodeMirrorExtensionBlockRenderer } from '@/components/renderer/CodeMirrorExtensionBlockRenderer'
import { PropertySchemaBlockRenderer } from '@/components/renderer/PropertySchemaBlockRenderer'

const USER = vi.hoisted(() => ({id: 'user-1', name: 'Alice'}))
vi.mock('@/components/Login.tsx', () => ({
  useUser: () => USER, useIsLocalOnly: () => true, useSignOut: () => async () => {},
}))

const WS = 'ws-malformed'
const uuid = (n: number) => `00000000-0000-4000-8000-00000000000${n}`
const PAGE = uuid(1)
const BAD = uuid(2)

const JUNK_UI_STATE = {
  activePanelId: 5, panelViewMode: 5, panelMaximized: 5, isEditing: 5, focusedBlockLocation: 5,
  editorSelection: 5, scrollTop: 'x', blockSelectionState: 5, editorFocusRequest: 'x', showProperties: 5,
}

let sharedDb: TestDb
let repo: Repo

beforeAll(async () => {
  vi.stubGlobal('IntersectionObserver', undefined)
  vi.stubGlobal('matchMedia', (query: string) => ({
    matches: query.includes('min-width'), media: query, onchange: null,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, dispatchEvent: () => false,
  }))
  sharedDb = await createTestDb()
})
afterAll(async () => {
  vi.unstubAllGlobals()
  await sharedDb.cleanup()
})

const startRepo = () => {
  repo = createTestRepo({db: sharedDb.db, user: USER, appGenerators: true}).repo
  repo.setFacetRuntime(resolveFacetRuntimeSync(staticDataExtensions))
  repo.setActiveWorkspaceId(WS)
}

const boot = (blockId: string) => bootstrapWorkspace({
  repo, workspaceId: WS, freshlyCreated: false,
  requestedHash: `#${WS}/${blockId}`, requestedWorkspaceId: WS,
})

/** Overwrite a row's stored values the way a synced row replaces them. */
const plant = async (id: string, properties: unknown) => {
  await sharedDb.db.writeTransaction(tx =>
    tx.execute('UPDATE blocks SET properties_json = ? WHERE id = ?', [JSON.stringify(properties), id]))
}

beforeEach(async () => {
  vi.spyOn(console, 'warn').mockImplementation(() => {})
  vi.spyOn(console, 'error').mockImplementation(() => {})
  await resetTestDb(sharedDb.db)
  startRepo()
  await repo.tx(async tx => {
    const create = (id: string, parentId: string | null, orderKey: string, content: string) =>
      tx.create({id, workspaceId: WS, parentId, orderKey, content})
    await create(PAGE, null, 'a0', 'The page')
    await create(uuid(3), PAGE, 'a0', 'FIRST')
    await create(BAD, PAGE, 'a1', 'BAD')
    await create(uuid(4), PAGE, 'a2', 'LAST')
  }, {scope: ChangeScope.BlockDefault})
})
afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

/** Open `blockId` as a reload does, once `sessionProperties` replaced the layout session's. */
const openShell = async (blockId: string, sessionProperties?: unknown): Promise<RenderResult> => {
  const {id: sessionId} = await boot(blockId)
  await repo.awaitProcessors()
  if (sessionProperties !== undefined) await plant(sessionId, sessionProperties)
  startRepo()
  await boot(blockId)
  return render(
    <ErrorBoundary fallbackRender={() => <div>THE WHOLE APP FAILED</div>}>
      <RepoContext value={repo}>
        <PowerSyncContext value={repo.db as never}>
          <Suspense fallback={null}>
            <LayoutRootContext.Provider value={{rootBlockId: sessionId, onLayoutHashChanged: () => {}}}>
              <BlockContextProvider initialValue={{layoutBoundary: true, safeMode: true}}>
                <AppRuntimeProvider safeMode>
                  <BlockComponent blockId={sessionId}/>
                </AppRuntimeProvider>
              </BlockContextProvider>
            </LayoutRootContext.Provider>
          </Suspense>
        </PowerSyncContext>
      </RepoContext>
    </ErrorBoundary>,
  )
}

describe('the shell over malformed rows', {timeout: 30_000}, () => {
  it.each([
    ['a numeric renderer', {renderer: 5}],
    ['the renderer of an empty block', {renderer: 'missingData'}],
    ['an inherited object key as its renderer', {renderer: 'constructor'}],
    ['a string types list', {types: 'x'}],
    ['a value of the wrong shape under every key read for each block', JUNK_UI_STATE],
  ])('shows the page when the layout session holds %s', async (_, properties) => {
    const {container} = await openShell(PAGE, properties)
    await vi.waitFor(() => expect(container.textContent).toContain('LAST'), {timeout: 10_000})
    expect(container.querySelector('button')).toBeTruthy()
  })

  it.each([
    ['nothing wrong', {}],
    ['a string types list', {types: 'x'}],
    ['a numeric renderer', {renderer: 5}],
    ['an inherited object key as its renderer', {renderer: 'toString'}],
    ['no property bag', null],
    ['the shell as its renderer', {renderer: 'topLevel'}],
    ['a pane on itself as its renderer', {renderer: 'panel', topLevelBlockId: BAD}],
    ['the layout as its renderer', {renderer: 'layout'}],
  ])('shows the rest of the page when a child holds %s', async (_, properties) => {
    await plant(BAD, properties)
    const {container} = await openShell(PAGE)
    await vi.waitFor(() => {
      expect(container.textContent).toContain('FIRST')
      expect(container.textContent).toContain('LAST')
    }, {timeout: 10_000})
  })

  it('shows the page when its pane holds values of the wrong shape', async () => {
    const {id: sessionId} = await boot(PAGE)
    const {id: paneId} = await sharedDb.db.get<{id: string}>('SELECT id FROM blocks WHERE parent_id = ?', [sessionId])
    await plant(paneId, {...JUNK_UI_STATE, types: ['panel'], topLevelBlockId: PAGE})
    const {container} = await openShell(PAGE)
    await vi.waitFor(() => expect(container.textContent).toContain('LAST'), {timeout: 10_000})
    expect(container.textContent).not.toContain('Something went wrong')
  })

  it('draws every block, the shell included, when a renderer throws on being asked', async () => {
    vi.spyOn(CodeMirrorExtensionBlockRenderer, 'canRender').mockImplementation(() => { throw new Error('unreadable block') })
    const {container} = await openShell(PAGE)
    await vi.waitFor(() => expect(container.textContent).toContain('LAST'), {timeout: 10_000})
    expect(container.textContent).not.toContain('Something went wrong')
  })

  it('confines a block for which choosing the renderer throws', async () => {
    for (const renderer of [CodeMirrorExtensionBlockRenderer, PropertySchemaBlockRenderer]) {
      vi.spyOn(renderer, 'canRender').mockImplementation(({block}) => block.id === BAD)
    }
    vi.spyOn(CodeMirrorExtensionBlockRenderer, 'priority').mockImplementation(() => { throw new Error('unreadable block') })
    const {container} = await openShell(PAGE)
    await vi.waitFor(() => {
      expect(container.textContent).toContain('FIRST')
      expect(container.textContent).toContain('Something went wrong: unreadable block')
      expect(container.textContent).toContain('LAST')
    }, {timeout: 10_000})
  })

  it('still draws a block whose types list is a string', async () => {
    await plant(BAD, {types: 'x'})
    const {container} = await openShell(PAGE)
    await vi.waitFor(() => expect(container.textContent).toContain('BAD'), {timeout: 10_000})
  })

  it('leaves every renderer the app ships able to say whether it draws a malformed block', async () => {
    const runtime = resolveAppRuntimeSync(staticAppExtensions({repo}), {
      overrides: new Map(), context: {repo, workspaceId: WS, safeMode: false},
    })
    const renderers = Object.entries(runtime.read(blockRenderersFacet))
    expect(renderers.map(([id]) => id)).toContain('srsReviewDeck')
    for (const properties of [{types: 'x'}, {types: [5]}, {topLevelBlockId: 5}]) {
      await plant(BAD, properties)
      repo.cache.deleteSnapshot(BAD)
      await repo.load(BAD)
      const props = {block: repo.block(BAD), context: {panelId: 'pane'}}
      const asked = renderers.filter(([, renderer]) => renderer.canRender)
      expect(asked.filter(([, renderer]) => renderer.canRender!(props)).map(([id]) => id)).toEqual([])
    }
  })
})
