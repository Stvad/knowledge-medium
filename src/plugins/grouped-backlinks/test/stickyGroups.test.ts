// @vitest-environment node
import { describe, expect, it } from 'vitest'
import type { GroupedBacklinksResult } from '../query.ts'
import { stabilizeGroupedResult, type StickyGroupsState } from '../stickyGroups.ts'

type Group = GroupedBacklinksResult['groups'][number]
const g = (groupId: string, ...sourceIds: string[]): Group =>
  ({groupId, label: groupId, sourceIds, fallback: groupId === 'other', blockId: null})

const resultOf = (groups: Group[]): GroupedBacklinksResult => {
  const sourceIds = [...new Set(groups.flatMap(group => group.sourceIds))]
  return {
    groups, total: sourceIds.length, unfilteredSourceIds: sourceIds,
    sourceParents: sourceIds.map(sourceId => ({sourceId, parentIds: []})),
  }
}

/** Feeds successive fresh groupings through, returning what is shown last. */
const show = (...steps: Group[][]): string[] => {
  let sticky: StickyGroupsState | null = null
  let shown: Group[] = []
  for (const step of steps) {
    const stable: ReturnType<typeof stabilizeGroupedResult<GroupedBacklinksResult>> = stabilizeGroupedResult(resultOf(step), sticky)
    sticky = stable.sticky
    shown = stable.result.groups
  }
  return shown.map(group => `${group.groupId}:${group.sourceIds.join('')}`)
}

describe('stabilizeGroupedResult', () => {
  it('shows a first grouping as it came', () => {
    expect(show([g('x', 'a', 'b'), g('y', 'c', 'd'), g('other', 'e')])).toEqual(['x:ab', 'y:cd', 'other:e'])
  })
  it('keeps a group that shrinks to one item, instead of moving it to Other', () => {
    expect(show([g('x', 'a', 'b'), g('other', 'e')], [g('other', 'e', 'b')])).toEqual(['x:b', 'other:e'])
  })
  it('keeps items put when a fresh grouping would pick another group', () => {
    expect(show(
      [g('x', 'a', 'b', 'c'), g('y', 'd', 'e')],
      [g('y', 'd', 'e', 'b', 'c')],
    )).toEqual(['x:bc', 'y:de'])
  })
  it('keeps group order when sizes change, and Other last', () => {
    expect(show(
      [g('x', 'a', 'b', 'c'), g('y', 'd', 'e'), g('other', 'f')],
      [g('y', 'd', 'e'), g('x', 'c'), g('new', 'm', 'n'), g('other', 'f')],
    )).toEqual(['x:c', 'y:de', 'new:mn', 'other:f'])
  })
  it('drops an emptied group and puts it back in place if an item returns', () => {
    const first = [g('x', 'a', 'b'), g('y', 'c', 'd')]
    const emptied = [g('y', 'c', 'd')]
    expect(show(first, emptied)).toEqual(['y:cd'])
    expect(show(first, emptied, [g('y', 'c', 'd'), g('other', 'a')])).toEqual(['x:a', 'y:cd'])
  })
  it('adds new items after the ones already shown', () => {
    expect(show([g('x', 'a', 'b')], [g('x', 'n', 'a', 'b')])).toEqual(['x:abn'])
  })
  it('does not lose or repeat an item', () => {
    const shown = show(
      [g('x', 'a', 'b'), g('y', 'c', 'd'), g('other', 'e')],
      [g('z', 'a', 'c', 'n'), g('other', 'd', 'e')],
    )
    expect(shown.map(entry => entry.split(':')[1]).join('').split('').sort().join('')).toBe('acden')
  })
})
