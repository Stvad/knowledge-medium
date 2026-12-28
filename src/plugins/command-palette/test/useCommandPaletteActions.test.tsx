// @vitest-environment happy-dom

import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { actionsFacet, actionContextsFacet } from '@/extensions/core.js'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet.js'
import { AppRuntimeContextProvider } from '@/extensions/runtimeContext.js'
import { defaultActionContextConfigs } from '@/shortcuts/defaultContexts.js'
import {
  type ActionConfig,
  ActionContextTypes,
  type BaseShortcutDependencies,
} from '@/shortcuts/types.js'
import { useCommandPaletteActions } from '../useCommandPaletteActions.ts'
import {
  commandPaletteAction,
  commandPaletteForBlockAction,
} from '../index.ts'

vi.mock('@/shortcuts/ActiveContexts.tsx', () => ({
  useActiveContextsState: () => activeContextsMock,
}))

let activeContextsMock: ReadonlyMap<string, BaseShortcutDependencies>

const renderHookWithRuntime = (runtime: FacetRuntime, open = true) =>
  renderHook(({open}) => useCommandPaletteActions(open, null), {
    initialProps: {open},
    wrapper: ({children}) => (
      <AppRuntimeContextProvider value={runtime}>{children}</AppRuntimeContextProvider>
    ),
  })

describe('useCommandPaletteActions isVisible filter', () => {
  it('skips visibility reads and list updates while closed, then refreshes on reopening', () => {
    const isVisible = vi.fn(() => true)
    const action: ActionConfig<typeof ActionContextTypes.NORMAL_MODE> = {
      id: 'visible', description: 'Visible', context: ActionContextTypes.NORMAL_MODE,
      isVisible, handler: vi.fn(),
    }
    const runtime = resolveFacetRuntimeSync([
      defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
      actionsFacet.of(action, {source: 'test'}),
    ])
    activeContextsMock = new Map([[ActionContextTypes.NORMAL_MODE, {
      block: {id: 'b'}, uiStateBlock: {id: 'b'},
    } as never]])
    const {result, rerender} = renderHookWithRuntime(runtime)
    expect(result.current.actions).toContain(action)
    expect(isVisible).toHaveBeenCalled()
    isVisible.mockClear()

    rerender({open: false})
    const closedActions = result.current.actions
    activeContextsMock = new Map(activeContextsMock)
    rerender({open: false})

    expect(isVisible).not.toHaveBeenCalled()
    expect(result.current.actions).toBe(closedActions)

    isVisible.mockReturnValue(false)
    rerender({open: true})
    expect(isVisible).toHaveBeenCalledOnce()
    expect(result.current.actions).not.toContain(action)
  })

  it('lists an action contributed in place after the first render', () => {
    const runtime = resolveFacetRuntimeSync([
      defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
    ])
    activeContextsMock = new Map([[ActionContextTypes.GLOBAL, {} as never]])
    const {result} = renderHookWithRuntime(runtime)
    expect(result.current.actions).toEqual([])

    const late: ActionConfig<typeof ActionContextTypes.GLOBAL> = {
      id: 'late', description: 'Late', context: ActionContextTypes.GLOBAL, handler: vi.fn(),
    }
    act(() => runtime.setRuntimeContributions(actionsFacet, 'test.late', [late]))
    expect(result.current.actions.map(a => a.id)).toEqual(['late'])

    act(() => runtime.setRuntimeContributions(actionsFacet, 'test.late', []))
    expect(result.current.actions).toEqual([])
  })

  it('hides actions whose isVisible returns false against the active context deps', () => {
    const always: ActionConfig<typeof ActionContextTypes.NORMAL_MODE> = {
      id: 'always',
      description: 'Always',
      context: ActionContextTypes.NORMAL_MODE,
      handler: vi.fn(),
    }
    const gated: ActionConfig<typeof ActionContextTypes.NORMAL_MODE> = {
      id: 'gated',
      description: 'Gated',
      context: ActionContextTypes.NORMAL_MODE,
      isVisible: ({block}) => block.id === 'allowed',
      handler: vi.fn(),
    }
    const runtime = resolveFacetRuntimeSync([
      defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
      actionsFacet.of(commandPaletteAction, {source: 'test'}),
      actionsFacet.of(always, {source: 'test'}),
      actionsFacet.of(gated, {source: 'test'}),
    ])

    // First pass: deps have block 'denied' — gated should be filtered out.
    activeContextsMock = new Map<string, BaseShortcutDependencies>([
      [ActionContextTypes.NORMAL_MODE, {
        block: {id: 'denied'},
        uiStateBlock: {id: 'denied'},
      } as never],
    ])
    let result = renderHookWithRuntime(runtime).result.current
    expect(result.actions.map(a => a.id).sort()).toEqual(['always'])

    // Second pass: deps have block 'allowed' — gated now visible.
    activeContextsMock = new Map<string, BaseShortcutDependencies>([
      [ActionContextTypes.NORMAL_MODE, {
        block: {id: 'allowed'},
        uiStateBlock: {id: 'allowed'},
      } as never],
    ])
    result = renderHookWithRuntime(runtime).result.current
    expect(result.actions.map(a => a.id).sort()).toEqual(['always', 'gated'])
  })

  it('hides both palette-opening actions from the palette list', () => {
    const runtime = resolveFacetRuntimeSync([
      defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
      actionsFacet.of(commandPaletteAction, {source: 'test'}),
      actionsFacet.of(commandPaletteForBlockAction, {source: 'test'}),
    ])

    activeContextsMock = new Map<string, BaseShortcutDependencies>([
      [ActionContextTypes.NORMAL_MODE, {
        block: {id: 'b'},
        uiStateBlock: {id: 'b'},
      } as never],
    ])
    const {result} = renderHookWithRuntime(runtime)
    const ids = result.current.actions.map(a => a.id)
    expect(ids).not.toContain(commandPaletteAction.id)
    expect(ids).not.toContain(commandPaletteForBlockAction.id)
  })

  it('passes through actions without a isVisible predicate (default visible)', () => {
    const noPred: ActionConfig<typeof ActionContextTypes.NORMAL_MODE> = {
      id: 'no-pred',
      description: 'No predicate',
      context: ActionContextTypes.NORMAL_MODE,
      handler: vi.fn(),
    }
    const runtime = resolveFacetRuntimeSync([
      defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
      actionsFacet.of(commandPaletteAction, {source: 'test'}),
      actionsFacet.of(noPred, {source: 'test'}),
    ])

    activeContextsMock = new Map<string, BaseShortcutDependencies>([
      [ActionContextTypes.NORMAL_MODE, {
        block: {id: 'b'},
        uiStateBlock: {id: 'b'},
      } as never],
    ])
    const {result} = renderHookWithRuntime(runtime)
    expect(result.current.actions.map(a => a.id)).toContain('no-pred')
  })
})
