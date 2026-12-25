// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { buildGroupedBacklinks, type GroupedBacklinkCandidate } from '../grouping.ts'

const inGroup = (groupId: string, sourceIds: readonly string[]): GroupedBacklinkCandidate[] =>
  sourceIds.map(sourceId => ({sourceId, groupId, groupLabel: groupId, kind: 'ref'}))

const grouped = (sourceOrder: readonly string[], candidates: readonly GroupedBacklinkCandidate[]) =>
  buildGroupedBacklinks({targetIds: ['target'], sourceOrder, candidates})
    .map(({groupId, sourceIds}) => [groupId, sourceIds])

describe('buildGroupedBacklinks', () => {
  it('takes the largest group first, then the largest of what that leaves', () => {
    expect(grouped(['a', 'b', 'c', 'd', 'e', 'f', 'g'], [
      ...inGroup('early', ['a', 'b', 'c']),
      ...inGroup('largest', ['g', 'c', 'b', 'd']),
      // Three to begin with, and still two after `largest`: `early` has one.
      ...inGroup('late', ['d', 'e', 'f']),
    ])).toEqual([
      ['largest', ['b', 'c', 'd', 'g']],
      ['late', ['e', 'f']],
      ['__grouped_backlinks_other__', ['a']],
    ])
  })
})
