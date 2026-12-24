// @vitest-environment happy-dom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { Handle } from '@/data/api'
import type { Block } from '@/data/block'
import { actionsFacet } from '@/extensions/core.js'
import { resolveFacetRuntimeSync, type FacetRuntime } from '@/facets/facet.js'
import { ActionContextTypes, type ActionConfig, type ActionTrigger } from '@/shortcuts/types.js'
import { stillAllowed, type GroupedBacklinksGroupHeaderAction, type GroupHeaderActionScope } from '../facet.ts'
import { GroupHeaderAction } from '../GroupHeaderActionButton.tsx'

const state = vi.hoisted(() => ({
  runtime: undefined as FacetRuntime | undefined,
  dispatched: [] as string[][],
  trigger: undefined as ActionTrigger | undefined,
}))
vi.mock('@/extensions/runtimeContext.ts', () => ({useAppRuntime: () => state.runtime}))
vi.mock('@/data/globalState.ts', () => ({useUIStateBlock: () => ({id: 'ui'})}))
vi.mock('@/shortcuts/runAction.ts', () => ({
  dispatchActionWithDeps: (_id: string, {selectedBlocks}: {selectedBlocks: Block[]}, trigger: ActionTrigger) => {
    state.dispatched.push(selectedBlocks.map(block => block.id))
    state.trigger = trigger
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
    load: () => value ? Promise.resolve(value) : new Promise<string[]>(() => {}),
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

it('acts on the whole group when the entry does not narrow it', async () => {
  show()
  fireEvent.click(screen.getByRole('button', {name: 'Move'}))
  expect(state.dispatched).toEqual([['a', 'b', 'c']])
  expect(await stillAllowed(state.trigger!, blocks)).toBe(blocks)
})

it('acts only on the allowed members, says how many, and follows the list', async () => {
  const ids = liveIds()
  show({actsOn: () => ids.handle})
  expect(screen.queryByRole('button')).toBeNull()

  ids.set(['c', 'a', 'elsewhere'])
  const button = screen.getByRole('button', {name: 'Move (2 of 3)'})
  expect(button).toHaveTextContent('2/3')
  fireEvent.click(button)
  expect(state.dispatched).toEqual([['a', 'c']])

  // An action that waits before it writes asks again.
  ids.set(['a'])
  expect(await stillAllowed(state.trigger!, [blocks[0]!, blocks[2]!])).toEqual([blocks[0]])

  ids.set(['a', 'b', 'c'])
  expect(screen.getByRole('button', {name: 'Move'})).toHaveTextContent('')
  ids.set([])
  expect(screen.queryByRole('button')).toBeNull()
})

it('asks for the list again when an extension changes the runtime', () => {
  const before = liveIds()
  const after = liveIds()
  const entry = {actionId: 'move', actsOn: (_scope: GroupHeaderActionScope, runtime: FacetRuntime) =>
    runtime.read(actionsFacet).length > 1 ? after.handle : before.handle}
  const element = () => <GroupHeaderAction entry={entry} sourceBlocks={blocks} scope={scope}/>
  const view = render(element())
  before.set(['a', 'b'])
  after.set(['a'])
  expect(screen.getByRole('button', {name: 'Move (2 of 3)'})).toBeTruthy()

  state.runtime = resolveFacetRuntimeSync([action, {...action, id: 'added'}].map(each =>
    actionsFacet.of(each as ActionConfig, {source: 'test'})))
  view.rerender(element())
  expect(screen.getByRole('button', {name: 'Move (1 of 3)'})).toBeTruthy()
})
