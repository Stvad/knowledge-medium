import { describe, expect, it } from 'vitest'
import { ChangeScope, codecs, defineProperty, type BlockData } from '@/data/api'
import { matchMemberValueChildren, pendingRowsByPosition } from './propertyChildrenProcessor'

const schema = defineProperty('refs', {codec: codecs.refList(), defaultValue: [], changeScope: ChangeScope.BlockDefault})

const row = (id: string, content: string): BlockData => ({id, content, referenceTargetId: null} as BlockData)
const readableA = row('row-a', '((target-a))')
const pendingC = row('row-c', '[[Name C]]')

const placements = (values: BlockData[], contents: string[], stored: string[]) =>
  pendingRowsByPosition(schema, values, matchMemberValueChildren(schema, values, contents), stored)

describe('pendingRowsByPosition', () => {
  it('gives the pending row the last unmatched copy of a member it may hold', () => {
    expect(placements([readableA, pendingC], ['((target-a))', '((target-c))', '((target-c))'], ['((target-a))', '((target-c))']))
      .toEqual(new Map([[2, pendingC]]))
  })

  it('never lets a member a readable row matched take a hold', () => {
    // The second stored `target-a` has no row, so `a` is held once, but the
    // only `a` in the write is matched.
    expect(placements([readableA, pendingC], ['((target-a))', '((target-b))', '((target-c))'],
      ['((target-a))', '((target-a))', '((target-c))']))
      .toEqual(new Map([[2, pendingC]]))
  })
})
