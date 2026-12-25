// @vitest-environment happy-dom

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { StrictMode } from 'react'
import { ChangeScope, type User } from '@/data/api'
import type { Block } from '@/data/block'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { Repo } from '@/data/repo'
import * as outlinePrefetch from '@/data/outlinePrefetch'
import type { PropertyDisplayMode } from '@/data/propertyDisplayMode'
import { renderedChildIds } from '@/data/visibleChildren'
import {
  activePanelIdProp,
  panelMaximizedProp,
  focusedBlockLocationProp,
  panelViewModeProp,
  peekFocusedBlockLocation,
  scrollTopProp,
  topLevelBlockIdProp,
} from '@/data/properties'
import { BlockContextProvider } from '@/context/block'
import { PanelControlsContext, type PanelControls } from '@/context/panelControls'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext'
import { PanelRenderer } from './PanelRenderer'
import { BlockComponent } from '@/components/BlockComponent.js'
import { useActionContext } from '@/shortcuts/useActionContext'
import { ActionContextTypes } from '@/shortcuts/types'
import { defaultActionsExtension } from '@/shortcuts/defaultShortcuts'
import { keybindingOverridesFacet, type KeybindingOverride } from '@/shortcuts/keybindingOverrides'
import { navigateInPanel, panelHistory } from '@/utils/panelHistory'
import { outlineRenderScopeId, panelRenderScopeId } from '@/utils/renderScope'

const repoRef = vi.hoisted(() => ({
  current: undefined as Repo | undefined,
}))

const selectionStore = vi.hoisted(() => {
  const listeners = new Set<() => void>()
  const store = {
    current: {selectedBlockIds: [] as string[], anchorBlockId: null as string | null},
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    set(next: {selectedBlockIds: string[]; anchorBlockId: string | null}) {
      store.current = next
      for (const listener of listeners) listener()
    },
    reset() {
      store.current = {selectedBlockIds: [], anchorBlockId: null}
      listeners.clear()
    },
  }
  return store
})

vi.mock('@/context/repo', () => ({
  useRepo: () => {
    if (!repoRef.current) throw new Error('test repo not initialised')
    return repoRef.current
  },
}))

vi.mock('@/data/globalState', async () => {
  const actual = await vi.importActual<typeof import('@/data/globalState')>('@/data/globalState')
  const {useSyncExternalStore} = await vi.importActual<typeof import('react')>('react')
  return {
    ...actual,
    useSelectionState: () => {
      const current = useSyncExternalStore(
        selectionStore.subscribe,
        () => selectionStore.current,
        () => selectionStore.current,
      )
      return [current, vi.fn()]
    },
  }
})

vi.mock('@/shortcuts/useActionContext', () => ({
  useActionContext: vi.fn(),
}))

// The aligner's own pixel math is pinned in `panelScrollAnchor.test.ts` (and
// needs real layout, which happy-dom has none of). What belongs here is which
// anchor the pane hands it — and whether it reaches for one at all.
const alignScrollportToRow = vi.hoisted(() => vi.fn(() => () => {}))
vi.mock('@/utils/panelScrollAnchor', async () => {
  const actual = await vi.importActual<typeof import('@/utils/panelScrollAnchor')>(
    '@/utils/panelScrollAnchor',
  )
  return {...actual, alignScrollportToRow}
})

vi.mock('@/components/BlockComponent.tsx', async () => {
  const {useBlockContext} = await vi.importActual<typeof import('@/context/block')>('@/context/block')
  return {
    BlockComponent: vi.fn(({blockId}: {blockId: string}) => {
      // Surface the context the top-level block render receives so tests can
      // pin the per-pane render scope and the panelViewMode threading.
      const context = useBlockContext()
      return (
        <div
          data-testid="panel-top-level-block"
          data-block-id={blockId}
          data-context-render-scope-id={typeof context.renderScopeId === 'string' ? context.renderScopeId : ''}
          data-context-view-mode={typeof context.panelViewMode === 'string' ? context.panelViewMode : ''}
        >
          <button
            type="button"
            data-testid="panel-content-control"
            onPointerDown={event => event.stopPropagation()}
          />
        </div>
      )
    }),
  }
})

/** Whether the active workspace reads its properties from child blocks. */
const childBacked = vi.hoisted(() => ({current: false}))
vi.mock('@/hooks/useWorkspaces', () => ({
  useActiveWorkspaceId: () => WS,
  useWorkspaces: () => ({
    workspaces: [{id: WS, propertiesMigration: childBacked.current ? 'children' : null}],
    isLoading: false,
  }),
}))

const WS = 'ws-1'
const USER: User = {id: 'user-1', name: 'Alice'}

interface Harness {
  h: TestDb
  repo: Repo
  runtime: FacetRuntime
  panel: Block
}

const setup = async (): Promise<Harness> => {
  await resetTestDb(sharedDb.db)
  const h = sharedDb
  const { repo } = createTestRepo({
    db: h.db,
    user: USER,
    startSyncObserver: false,
  })
  repo.setActiveWorkspaceId(WS)
  const runtime = resolveFacetRuntimeSync([])

    await repo.tx(async tx => {
      await tx.create({
        id: 'layout-session',
        workspaceId: WS,
        parentId: null,
        orderKey: 'a0',
        content: 'Layout session',
        properties: {
          [activePanelIdProp.name]: activePanelIdProp.codec.encode('panel-a'),
        },
      })
      await tx.create({
        id: 'page-a',
        workspaceId: WS,
        parentId: null,
        orderKey: 'a1',
        content: 'Page A',
      })
      await tx.create({
        id: 'panel-a',
        workspaceId: WS,
        parentId: 'layout-session',
        orderKey: 'a2',
        content: 'Panel A',
        properties: {
          [topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('page-a'),
      },
    })
  }, {scope: ChangeScope.BlockDefault, description: 'create panel renderer fixture'})

  repoRef.current = repo
  return {h, repo, runtime, panel: repo.block('panel-a')}
}

let sharedDb: TestDb
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })

describe('PanelRenderer', () => {
  let env: Harness

  beforeEach(async () => {
    selectionStore.reset()
    vi.mocked(BlockComponent).mockClear()
    vi.mocked(useActionContext).mockClear()
    alignScrollportToRow.mockClear()
    childBacked.current = false
    env = await setup()
  })

  afterEach(async () => {
    panelHistory.clear(env.panel.id)
    cleanup()
    repoRef.current = undefined
  })

  const panelTree = (stackedPanel = false) => (
      <AppRuntimeContextProvider value={env.runtime}>
        <BlockContextProvider
          initialValue={{
            layoutBoundary: true,
            panelId: env.panel.id,
            stackedPanel,
          }}
        >
          <PanelRenderer block={env.panel}/>
        </BlockContextProvider>
      </AppRuntimeContextProvider>
  )

  const renderPanel = (stackedPanel = false) => render(panelTree(stackedPanel))

  const renderPanelInLayoutSession = async (
    activePanelId: string,
    {canClose = false, canMaximize = false, trackPanelFocus}: Partial<PanelControls> & {trackPanelFocus?: boolean} = {},
  ) => {
    await env.repo.block('layout-session').set(activePanelIdProp, activePanelId)

    return render(
      <AppRuntimeContextProvider value={env.runtime}>
        <BlockContextProvider
          initialValue={{
            layoutBoundary: true,
            layoutSessionBlockId: 'layout-session',
            panelId: env.panel.id,
            trackPanelFocus,
          }}
        >
          <PanelControlsContext value={{canClose, canMaximize}}>
            <PanelRenderer block={env.panel}/>
          </PanelControlsContext>
        </BlockContextProvider>
      </AppRuntimeContextProvider>,
    )
  }

  /** A page `id` with one row, `<id>-row`, neither ever read. */
  const createPageWithRow = (id: string) => env.repo.tx(async tx => {
    await tx.create({id, workspaceId: WS, parentId: null, orderKey: id, content: id})
    await tx.create({id: `${id}-row`, workspaceId: WS, parentId: id, orderKey: 'a0', content: 'row'})
  }, {scope: ChangeScope.BlockDefault, description: 'page with a row'})
  const listStatus = (id: string, view: PropertyDisplayMode) => renderedChildIds(env.repo.block(id), view).status()

  // `BlockComponent` is mocked here, so no row reads a list for itself.
  it('reads the page it is sent to ahead of its rows, under its own property display', async () => {
    await createPageWithRow('page-b')
    const {rerender} = renderPanel()
    // The workspace's row can arrive after the panel has mounted.
    childBacked.current = true
    rerender(panelTree())
    await act(() => navigateInPanel(env.panel, 'page-b'))
    await vi.waitFor(() => { expect(listStatus('page-b-row', 'non-hidden')).toBe('ready') })
    expect(listStatus('page-b-row', 'none')).toBe('idle')
  })

  it('stops reading ahead for a page once sent to another, and once closed', async () => {
    const reads: {id: string; signal: AbortSignal}[] = []
    const prefetch = vi.spyOn(outlinePrefetch, 'prefetchOutline')
      .mockImplementation(async (root, _scope, signal) => { reads.push({id: root.id, signal}) })
    const running = () => reads.filter(({signal}) => !signal.aborted).map(({id}) => id)
    try {
      const {unmount} = renderPanel()
      await act(() => navigateInPanel(env.panel, 'page-b'))
      expect(running()).toEqual(['page-b'])
      await act(() => navigateInPanel(env.panel, 'page-c'))
      expect(running()).toEqual(['page-c'])
      unmount()
      expect(running()).toEqual([])
      await navigateInPanel(env.panel, 'page-d')
      expect(reads.map(({id}) => id)).toEqual(['page-b', 'page-c'])
    } finally {
      prefetch.mockRestore()
    }
  })

  it('centers panel content inside a max-width frame', async () => {
    renderPanel()

    const contentFrame = (await screen.findByTestId('panel-top-level-block')).parentElement
    expect(contentFrame?.className).toContain('mx-auto')
    expect(contentFrame?.className).toContain('w-full')
    expect(contentFrame?.className).toContain('max-w-3xl')
  })

  it('ends panel chrome where the content ends and lets its empty space pass clicks through', async () => {
    renderPanel()

    const backButton = await screen.findByLabelText('Back')
    expect(backButton.className).toContain('pointer-events-auto')
    // `.panel-actions` (index.css) places the bar's right edge.
    expect(backButton.parentElement?.className).toContain('panel-actions')
    expect(backButton.parentElement?.className).toContain('pointer-events-none')
  })

  it('activates the panel from history chrome pointer events', async () => {
    panelHistory.push(env.panel.id, {blockId: 'page-prev'})
    await renderPanelInLayoutSession('panel-b')
    const sessionBlock = env.repo.block('layout-session')

    fireEvent.pointerDown(await screen.findByLabelText('Back'))

    await vi.waitFor(() => {
      expect(sessionBlock.peekProperty(activePanelIdProp)).toBe(env.panel.id)
    })
  })

  it('activates the panel from history chrome focus when focus tracking is enabled', async () => {
    panelHistory.push(env.panel.id, {blockId: 'page-prev'})
    await renderPanelInLayoutSession('panel-b', {trackPanelFocus: true})
    const sessionBlock = env.repo.block('layout-session')

    fireEvent.focus(await screen.findByLabelText('Back'))

    await vi.waitFor(() => {
      expect(sessionBlock.peekProperty(activePanelIdProp)).toBe(env.panel.id)
    })
  })

  it('activates the panel from content capture when child controls stop propagation', async () => {
    await renderPanelInLayoutSession('panel-b')
    const sessionBlock = env.repo.block('layout-session')

    fireEvent.pointerDown(await screen.findByTestId('panel-content-control'))

    await vi.waitFor(() => {
      expect(sessionBlock.peekProperty(activePanelIdProp)).toBe(env.panel.id)
    })
  })

  // `canMaximize` goes false the moment maximizing would be pointless —
  // mobile, or the siblings closed down to one. A pane already carrying the
  // flag must keep its restore affordance across that transition, or the state
  // is unclearable from the pane that has it.
  it('keeps the restore affordance on a flagged pane after maximizing stops being offered', async () => {
    await env.panel.set(panelMaximizedProp, true)

    await renderPanelInLayoutSession('panel-b', {canMaximize: false})

    expect(await screen.findByLabelText('Restore panel')).toBeTruthy()
  })

  it('offers no maximize affordance on an unflagged pane when maximizing is not available', async () => {
    await renderPanelInLayoutSession('panel-b', {canMaximize: false})

    await screen.findByLabelText('Back') // chrome is mounted
    expect(screen.queryByLabelText('Maximize panel')).toBeNull()
    expect(screen.queryByLabelText('Restore panel')).toBeNull()
  })

  it('shows the current panel bindings by mode and drops cleared shortcuts', async () => {
    env.runtime = resolveFacetRuntimeSync(defaultActionsExtension({repo: env.repo}))
    const setOverrides = (overrides: readonly Omit<KeybindingOverride, 'source'>[]) => {
      act(() => env.runtime.setRuntimeContributions(
        keybindingOverridesFacet, 'test', overrides.map(override => ({...override, source: 'test'})),
      ))
    }
    const normal = {actionId: 'toggle_maximize_panel', context: ActionContextTypes.NORMAL_MODE}
    const edit = {actionId: 'edit.cm.toggle_maximize_panel', context: ActionContextTypes.EDIT_MODE_CM}
    setOverrides([
      {...normal, binding: {keys: 'F8'}},
      {...edit, binding: {keys: 'F8'}},
      {actionId: 'close_current_panel', binding: {keys: 'F10'}},
      {actionId: 'edit.cm.close_current_panel', binding: {keys: 'F10'}},
    ])

    await renderPanelInLayoutSession(env.panel.id, {canMaximize: true, canClose: true})
    const maximize = await screen.findByRole('button', {name: 'Maximize panel'})
    expect(maximize).toHaveAttribute('title', 'Maximize panel (F8 in edit mode or Vim normal mode)')
    const close = screen.getByRole('button', {name: 'Close panel'})
    expect(close).toHaveAttribute('title', 'Close panel (F10 in edit mode or Vim normal mode)')

    setOverrides([
      {...normal, binding: {keys: 'F8'}},
      {...edit, binding: {keys: 'F9'}},
      {actionId: 'close_current_panel', binding: {keys: '$mod+w'}},
      {actionId: 'edit.cm.close_current_panel', binding: {keys: '$mod+w'}},
    ])
    expect(maximize).toHaveAttribute('title', 'Maximize panel (F8 in Vim normal mode, F9 in edit mode)')
    expect(close.getAttribute('title')).toContain('Your browser may close the tab')

    await act(() => env.panel.set(panelMaximizedProp, true))
    const restore = await screen.findByRole('button', {name: 'Restore panel'})
    expect(restore).toHaveAttribute('title', 'Restore panel (F8 in Vim normal mode, F9 in edit mode)')

    setOverrides([
      {...normal, binding: {unbound: true}},
      {...edit, binding: {keys: 'F9'}},
    ])
    expect(restore).toHaveAttribute('title', 'Restore panel (F9 in edit mode)')

    await act(() => env.repo.block('layout-session').set(activePanelIdProp, 'panel-b'))
    expect(restore).toHaveAttribute('title', 'Restore panel')
    expect(screen.getByRole('button', {name: 'Close panel'})).toHaveAttribute('title', 'Close panel')

    await act(() => env.repo.block('layout-session').set(activePanelIdProp, env.panel.id))
    expect(restore).toHaveAttribute('title', 'Restore panel (F9 in edit mode)')
    setOverrides([
      {...normal, binding: {unbound: true}},
      {...edit, binding: {unbound: true}},
    ])
    expect(restore).toHaveAttribute('title', 'Restore panel')
  })

  it('does not activate the panel from close pointer events', async () => {
    await renderPanelInLayoutSession('panel-b', {canClose: true})
    const txSpy = vi.spyOn(env.repo, 'tx')

    fireEvent.pointerDown(await screen.findByLabelText('Close panel'))

    expect(txSpy).not.toHaveBeenCalled()
  })

  it('does not activate the panel from close focus events', async () => {
    await renderPanelInLayoutSession('panel-b', {canClose: true, trackPanelFocus: true})
    const sessionBlock = env.repo.block('layout-session')

    fireEvent.focus(await screen.findByLabelText('Close panel'))

    expect(sessionBlock.peekProperty(activePanelIdProp)).toBe('panel-b')
  })

  it('keeps the content frame and chrome mounted when scroll ownership changes', async () => {
    const view = renderPanel()
    const body = await screen.findByTestId('panel-top-level-block')
    const contentFrame = body.parentElement
    const chromeFrame = (await screen.findByLabelText('Back')).parentElement
    expect(contentFrame?.className).toContain('max-w-3xl')

    view.rerender(panelTree(true))

    expect(await screen.findByTestId('panel-top-level-block')).toBe(body)
    expect(body.isConnected).toBe(true)
    expect(body.parentElement).toBe(contentFrame)
    expect((await screen.findByLabelText('Back')).parentElement).toBe(chromeFrame)
    expect(contentFrame?.className).toContain('max-w-3xl')
    expect(document.querySelector('[data-panel-scrollport]')?.className).toContain('overflow-visible')

    view.rerender(panelTree(false))
    expect(await screen.findByTestId('panel-top-level-block')).toBe(body)
    expect(body.parentElement).toBe(contentFrame)
    expect(document.querySelector('[data-panel-scrollport]')?.className).toContain('overflow-y-auto')
  })

  it('keeps stacked content centered while the outer stack owns scrolling', async () => {
    renderPanel(true)

    const body = await screen.findByTestId('panel-top-level-block')
    expect(body.parentElement?.className).toContain('mx-auto')
    expect(body.parentElement?.className).toContain('max-w-3xl')
    const scrollport = document.querySelector('[data-panel-scrollport]')
    expect(scrollport?.className).toContain('overflow-visible')
    expect(scrollport?.className).not.toContain('overflow-y-auto')
  })

  it('keeps a centered content frame in an ordinary panel column', async () => {
    renderPanel()

    const topLevelBlock = await screen.findByTestId('panel-top-level-block')
    expect(topLevelBlock.parentElement?.className).toContain('mx-auto')
    expect(topLevelBlock.parentElement?.className).toContain('max-w-3xl')
  })

  it('keeps selection-state updates out of the panel body render path', async () => {
    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    vi.mocked(BlockComponent).mockClear()
    vi.mocked(useActionContext).mockClear()

    act(() => {
      selectionStore.set({selectedBlockIds: ['page-a'], anchorBlockId: 'page-a'})
    })

    expect(BlockComponent).not.toHaveBeenCalled()
    expect(useActionContext).toHaveBeenLastCalledWith(
      ActionContextTypes.MULTI_SELECT_MODE,
      expect.objectContaining({
        selectedBlocks: [env.repo.block('page-a')],
        anchorBlock: env.repo.block('page-a'),
      }),
      true,
    )
  })

  it('does not activate multi-select shortcuts for an inactive panel selection', async () => {
    selectionStore.set({selectedBlockIds: ['page-a'], anchorBlockId: 'page-a'})
    await renderPanelInLayoutSession('panel-b')
    await screen.findByTestId('panel-top-level-block')

    expect(vi.mocked(useActionContext).mock.calls.length).toBe(0)
  })

  it('ignores retired focused block ids for history snapshots', async () => {
    await env.repo.tx(async tx => {
      await tx.update(env.panel.id, {
        properties: {
          [topLevelBlockIdProp.name]: topLevelBlockIdProp.codec.encode('page-a'),
          focusedBlockId: 'legacy-child',
        },
      })
    }, {scope: ChangeScope.UiState, description: 'seed retired focusedBlockId'})
    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    expect(panelHistory.snapshot(env.panel.id)?.focusedLocation).toBeUndefined()
  })

  it('renders the top-level block under a per-pane render scope', async () => {
    renderPanel(false)
    const el = await screen.findByTestId('panel-top-level-block')
    expect(el.getAttribute('data-context-render-scope-id'))
      .toBe(panelRenderScopeId('panel-a', 'page-a'))
  })

  it('threads panelViewMode into the top-level block context when the prop is set', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty(env.panel.id, panelViewModeProp, 'video-notes')
    }, {scope: ChangeScope.UiState, description: 'seed panel view mode'})
    renderPanel(false)
    const el = await screen.findByTestId('panel-top-level-block')
    expect(el.getAttribute('data-context-view-mode')).toBe('video-notes')
  })

  it('renders the pane without the mode when the stored view mode is malformed', async () => {
    await env.h.db.writeTransaction(tx => tx.execute(
      'UPDATE blocks SET properties_json = ? WHERE id = ?',
      [JSON.stringify({[topLevelBlockIdProp.name]: 'page-a', [panelViewModeProp.name]: 5}), env.panel.id]))
    env.repo.cache.deleteSnapshot(env.panel.id)
    await env.panel.load()

    await renderPanel()
    expect(screen.getByTestId('panel-top-level-block').getAttribute('data-context-view-mode')).toBe('')
  })

  it('panelViewMode is absent from the context when the prop is unset', async () => {
    renderPanel(false)
    const el = await screen.findByTestId('panel-top-level-block')
    expect(el.getAttribute('data-context-view-mode')).toBe('')
  })

  it('rewrites a legacy outline-scoped stored focus location to the per-pane scope (deletable shim)', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, {
        blockId: 'child-x',
        renderScopeId: outlineRenderScopeId('page-a'), // pre-deploy pane scope
      })
    }, {scope: ChangeScope.UiState, description: 'seed legacy focus scope'})
    renderPanel(false)
    const el = await screen.findByTestId('panel-top-level-block')

    await vi.waitFor(() => {
      expect(peekFocusedBlockLocation(env.panel)).toEqual({
        blockId: 'child-x', // preserved
        renderScopeId: panelRenderScopeId('panel-a', 'page-a'),
      })
    })
    // useInFocus-style strict compare now matches the rendered scope.
    expect(el.getAttribute('data-context-render-scope-id'))
      .toBe(peekFocusedBlockLocation(env.panel)?.renderScopeId)
  })

  it('leaves non-legacy stored focus locations alone', async () => {
    const location = {blockId: 'child-x', renderScopeId: 'embed:parent:child-x:0'}
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, location)
    }, {scope: ChangeScope.UiState, description: 'seed embed focus scope'})
    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    // Settle any mount effects, then confirm the shim did not touch it.
    await act(async () => {})
    expect(peekFocusedBlockLocation(env.panel)).toEqual(location)
  })

  // A stored pixel offset means a different place after a reload: rows mount
  // lazily and their measured heights die with the page, so the document the
  // offset was taken against no longer exists. The cursor is the anchor.
  it('restores the pane by scrolling to its stored cursor row', async () => {
    const location = {blockId: 'child-x', renderScopeId: panelRenderScopeId('panel-a', 'page-a')}
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, location)
    }, {scope: ChangeScope.UiState, description: 'seed stored cursor'})

    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow).toHaveBeenCalledWith(expect.anything(), location, {})
  })

  // The offset rides along as the FLOOR, not the alternative: a cursor whose row
  // can never be re-resolved (an embed target, a layout root with no shell)
  // would otherwise strand the pane at the top — worse than the pixel restore.
  it('hands the stored offset down as the fallback for an unreachable cursor', async () => {
    const location = {blockId: 'child-x', renderScopeId: panelRenderScopeId('panel-a', 'page-a')}
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, location)
      await tx.setProperty('panel-a', scrollTopProp, 480)
    }, {scope: ChangeScope.UiState, description: 'seed cursor and offset'})

    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow)
      .toHaveBeenCalledWith(expect.anything(), location, {fallbackScrollTop: 480})
  })

  it('prefers a history restore cursor over the one still on the pane', async () => {
    const stale = {blockId: 'child-x', renderScopeId: panelRenderScopeId('panel-a', 'page-a')}
    const restored = {blockId: 'child-y', renderScopeId: panelRenderScopeId('panel-a', 'page-a')}
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, stale)
    }, {scope: ChangeScope.UiState, description: 'seed stored cursor'})
    panelHistory.enqueueRestore('panel-a', {focusedLocation: restored})

    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow).toHaveBeenCalledWith(expect.anything(), restored, {})
  })

  // `writePanelContent` MANUFACTURES a cursor on the destination's top-level
  // block when the snapshot has none, so peeking at the pane would read that
  // invention and anchor to the top — throwing away the offset the snapshot
  // exists to replay. Scrolling alone never creates a cursor, so this is the
  // norm for anyone who scrolls without clicking.
  it('replays the offset for a history visit that was scrolled but never focused', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, {
        blockId: 'page-a',
        renderScopeId: panelRenderScopeId('panel-a', 'page-a'),
      })
    }, {scope: ChangeScope.UiState, description: 'manufactured cursor'})
    panelHistory.enqueueRestore('panel-a', {scrollTop: 512})

    renderPanel(false)
    const topLevel = await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow).not.toHaveBeenCalled()
    expect(topLevel.closest('[data-panel-scrollport]')?.scrollTop).toBe(512)
  })

  // Under `StrictMode` — which `main.tsx` enables — the effect runs setup,
  // cleanup, setup. `consumeRestore` is destructive, so the replay used to find
  // nothing, peek the cursor `writePanelContent` manufactures for a cursorless
  // visit, and anchor to the top, undoing the offset the first pass restored.
  it('keeps a cursorless restore across the StrictMode effect replay', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', focusedBlockLocationProp, {
        blockId: 'page-a',
        renderScopeId: panelRenderScopeId('panel-a', 'page-a'),
      })
    }, {scope: ChangeScope.UiState, description: 'manufactured cursor'})
    panelHistory.enqueueRestore('panel-a', {scrollTop: 512})

    render(
      <StrictMode>
        <AppRuntimeContextProvider value={env.runtime}>
          <BlockContextProvider
            initialValue={{layoutBoundary: true, panelId: env.panel.id}}
          >
            <PanelRenderer block={env.panel}/>
          </BlockContextProvider>
        </AppRuntimeContextProvider>
      </StrictMode>,
    )
    const topLevel = await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow).not.toHaveBeenCalled()
    expect(topLevel.closest('[data-panel-scrollport]')?.scrollTop).toBe(512)
  })

  // A pane can be scrolled without ever being clicked or navigated in, so it
  // has no cursor to anchor to. The offset is still the best answer there.
  it('falls back to the stored scroll offset when the pane has no cursor', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty('panel-a', scrollTopProp, 640)
    }, {scope: ChangeScope.UiState, description: 'seed scroll offset'})

    renderPanel(false)
    const topLevel = await screen.findByTestId('panel-top-level-block')

    expect(alignScrollportToRow).not.toHaveBeenCalled()
    expect(topLevel.closest('[data-panel-scrollport]')?.scrollTop).toBe(640)
  })

  describe('the fade of a page that replaces another', () => {
    const animate = vi.fn()
    beforeEach(() => { Object.assign(Element.prototype, {animate}) })
    afterEach(() => {
      Reflect.deleteProperty(Element.prototype, 'animate')
      animate.mockClear()
    })
    const open = (blockId: string) => act(() => navigateInPanel(env.panel, blockId))

    it('runs on the page alone, and not when the panel opens', async () => {
      renderPanel(false)
      await screen.findByTestId('panel-top-level-block')
      expect(animate).not.toHaveBeenCalled()

      await open('page-b')
      await vi.waitFor(() => expect(animate).toHaveBeenCalledOnce())
      expect((animate.mock.contexts[0] as Element).hasAttribute('data-panel-text-frame')).toBe(true)
    })

    it('replaces the document-wide transition, which takes every click while it plays', async () => {
      const startViewTransition = vi.fn()
      Object.assign(document, {startViewTransition})
      try {
        renderPanel(false)
        await screen.findByTestId('panel-top-level-block')
        await open('page-b')
        expect(startViewTransition).not.toHaveBeenCalled()
        expect(env.panel.peekProperty(topLevelBlockIdProp)).toBe('page-b')
      } finally {
        Reflect.deleteProperty(document, 'startViewTransition')
      }
    })

    it('does not run for a reader who asked for less motion', async () => {
      vi.spyOn(window, 'matchMedia').mockImplementation(query => ({matches: query.includes('reduced-motion')}) as MediaQueryList)
      renderPanel(false)
      await screen.findByTestId('panel-top-level-block')
      await open('page-b')
      await act(async () => {})
      expect(animate).not.toHaveBeenCalled()
    })
  })

  it('captures the panel view mode in history snapshots', async () => {
    await env.repo.tx(async tx => {
      await tx.setProperty(env.panel.id, topLevelBlockIdProp, 'page-a')
      await tx.setProperty(env.panel.id, panelViewModeProp, 'video-notes')
    }, {scope: ChangeScope.UiState, description: 'seed panel view mode'})
    renderPanel(false)
    await screen.findByTestId('panel-top-level-block')

    expect(panelHistory.snapshot(env.panel.id)?.viewMode).toBe('video-notes')
  })
})
