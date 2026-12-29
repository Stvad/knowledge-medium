// @vitest-environment happy-dom

import { useLayoutEffect } from 'react'
import { describe, expect, it, vi } from 'vitest'
import { act, renderHook } from '@testing-library/react'
import { actionsFacet, actionContextsFacet } from '@/extensions/core.js'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet.js'
import { AppRuntimeContextProvider, useAppRuntime } from '@/extensions/runtimeContext.js'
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

const globalAction = (id: string): ActionConfig<typeof ActionContextTypes.GLOBAL> => ({
  id, description: id, context: ActionContextTypes.GLOBAL, handler: vi.fn(),
})

const emptyRuntime = () => resolveFacetRuntimeSync([
  defaultActionContextConfigs.map(c => actionContextsFacet.of(c)),
])

describe('useCommandPaletteActions list freshness', () => {
  it('lists an action contributed in place after the first render', () => {
    const runtime = emptyRuntime()
    activeContextsMock = new Map([[ActionContextTypes.GLOBAL, {} as never]])
    const {result} = renderHookWithRuntime(runtime)
    expect(result.current.actions).toEqual([])

    act(() => runtime.setRuntimeContributions(actionsFacet, 'test.late', [globalAction('late')]))
    expect(result.current.actions.map(a => a.id)).toEqual(['late'])

    act(() => runtime.setRuntimeContributions(actionsFacet, 'test.late', []))
    expect(result.current.actions).toEqual([])
  })

  it('lists an action contributed between the render and its effects, on each runtime', () => {
    // A layout effect runs after the hook has rendered and before any passive
    // effect, so this push lands before a listener could have been attached.
    const ContributeInLayoutEffect = () => {
      const runtime = useAppRuntime()
      useLayoutEffect(() => {
        runtime.setRuntimeContributions(actionsFacet, 'test.early', [globalAction(ids.get(runtime)!)])
      }, [runtime])
      return null
    }
    const first = emptyRuntime()
    const second = emptyRuntime()
    const ids = new Map([[first, 'on-first'], [second, 'on-second']])
    let current = first
    activeContextsMock = new Map([[ActionContextTypes.GLOBAL, {} as never]])

    const {result, rerender} = renderHook(() => useCommandPaletteActions(true, null), {
      wrapper: ({children}) => (
        <AppRuntimeContextProvider value={current}>
          <ContributeInLayoutEffect/>
          {children}
        </AppRuntimeContextProvider>
      ),
    })
    expect(result.current.actions.map(a => a.id)).toEqual(['on-first'])

    current = second
    rerender()
    expect(result.current.actions.map(a => a.id)).toEqual(['on-second'])
  })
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
