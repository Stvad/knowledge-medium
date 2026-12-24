// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Handle } from '@/data/api'
import type { Block } from '@/data/block'
import { actionsFacet } from '@/extensions/core.js'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet.js'
import { ActionContextTypes, type ActionConfig } from '@/shortcuts/types.js'
import type { GroupedBacklinksGroupHeaderAction, GroupHeaderActionScope } from '../facet.ts'
import { GroupHeaderAction } from '../GroupHeaderActionButton.tsx'

const state = vi.hoisted(() => ({
  runtime: undefined as FacetRuntime | undefined,
  dispatched: [] as string[][],
}))
vi.mock('@/extensions/runtimeContext.ts', () => ({useAppRuntime: () => state.runtime}))
vi.mock('@/data/globalState.ts', () => ({useUIStateBlock: () => ({id: 'ui'})}))
vi.mock('@/shortcuts/runAction.ts', () => ({
  dispatchActionWithDeps: (_id: string, {selectedBlocks}: {selectedBlocks: Block[]}) => {
    state.dispatched.push(selectedBlocks.map(block => block.id))
  },
}))

const action: ActionConfig<typeof ActionContextTypes.MULTI_SELECT_MODE> = {
  id: 'move', description: 'Move', context: ActionContextTypes.MULTI_SELECT_MODE, handler: () => {},
}
const blocks = ['a', 'b', 'c'].map(id => ({id}) as Block)
const scope = {workspaceId: 'ws', targetIds: ['day']} as unknown as GroupHeaderActionScope

/** A live list, `undefined` until first set. */
const liveIds = () => {
  let value: string[] | undefined
  const listeners = new Set<(ids: string[]) => void>()
  const handle = {
    key: 'ids',
    peek: () => value,
    status: () => value ? 'ready' : 'loading',
    load: () => new Promise<string[]>(() => {}),
    subscribe: (listener: (ids: string[]) => void) => { listeners.add(listener); return () => listeners.delete(listener) },
  } as unknown as Handle<readonly string[]>
  return {handle, set: (ids: string[]) => act(() => { value = ids; listeners.forEach(l => l(ids)) })}
}

const show = (entry: Partial<GroupedBacklinksGroupHeaderAction> = {}) =>
  render(<GroupHeaderAction entry={{actionId: 'move', ...entry}} sourceBlocks={blocks} scope={scope}/>)

beforeEach(() => {
  state.dispatched = []
  state.runtime = resolveFacetRuntimeSync(actionsFacet.of(action as ActionConfig, {source: 'test'}))
})
afterEach(cleanup)

it('acts on the whole group when the entry does not narrow it', () => {
  show()
  fireEvent.click(screen.getByRole('button', {name: 'Move'}))
  expect(state.dispatched).toEqual([['a', 'b', 'c']])
})

it('acts only on the allowed members, says how many, and follows the list', () => {
  const ids = liveIds()
  show({actsOn: () => ids.handle})
  expect(screen.queryByRole('button')).toBeNull()

  ids.set(['c', 'a', 'elsewhere'])
  const button = screen.getByRole('button', {name: 'Move (2 of 3)'})
  expect(button).toHaveTextContent('2/3')
  fireEvent.click(button)
  expect(state.dispatched).toEqual([['a', 'c']])

  ids.set(['a', 'b', 'c'])
  expect(screen.getByRole('button', {name: 'Move'})).toHaveTextContent('')
  ids.set([])
  expect(screen.queryByRole('button')).toBeNull()
})
