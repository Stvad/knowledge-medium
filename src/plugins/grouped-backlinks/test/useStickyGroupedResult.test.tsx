// @vitest-environment happy-dom
import { act, cleanup, renderHook, waitFor } from '@testing-library/react'
import { afterEach, expect, it } from 'vitest'
import type { GroupedBacklinksResult } from '../query.ts'
import { useStickyGroupedResult } from '../useStickyGroupedResult.ts'

const resultOf = (groups: Record<string, string[]>): GroupedBacklinksResult => {
  const sourceIds = Object.values(groups).flat()
  return {
    groups: Object.entries(groups).map(([groupId, ids]) =>
      ({groupId, label: groupId, sourceIds: ids, fallback: false, blockId: null})),
    total: sourceIds.length, unfilteredSourceIds: sourceIds,
    sourceParents: sourceIds.map(sourceId => ({sourceId, parentIds: []})),
  }
}
const handleOf = (key: string, load: () => Promise<GroupedBacklinksResult>) => ({key, load, subscribe: () => () => {}})
const shownIn = (result: GroupedBacklinksResult | null) =>
  result?.groups.map(group => `${group.groupId}:${group.sourceIds.join('')}`)
afterEach(cleanup)

it('keeps the arrangement when the handle changes under one baseline, and restarts it when the baseline does', async () => {
  const before = resultOf({x: ['a', 'b'], y: ['c', 'd']})
  const after = resultOf({y: ['c', 'd', 'b'], z: ['a', 'n']})
  const monday = handleOf('monday', async () => before)
  const tuesday = handleOf('tuesday', async () => after)
  const view = renderHook(
    ({handle, baselineKey}) => useStickyGroupedResult(handle, {baselineKey}),
    {initialProps: {handle: monday, baselineKey: 'since-may'}})
  await waitFor(() => expect(shownIn(view.result.current.result)).toEqual(['x:ab', 'y:cd']))

  view.rerender({handle: tuesday, baselineKey: 'since-may'})
  await waitFor(() => expect(shownIn(view.result.current.result)).toEqual(['x:ab', 'y:cd', 'z:n']))

  view.rerender({handle: tuesday, baselineKey: 'since-june'})
  await waitFor(() => expect(shownIn(view.result.current.result)).toEqual(['y:cdb', 'z:an']))
})

it('says when the first load failed, rather than showing an empty list', async () => {
  const failing = handleOf('failing', () => Promise.reject(new Error('no')))
  const view = renderHook(() => useStickyGroupedResult(failing))
  expect(view.result.current).toEqual({result: null, failed: false})
  await act(async () => {})
  await waitFor(() => expect(view.result.current).toEqual({result: null, failed: true}))
})
