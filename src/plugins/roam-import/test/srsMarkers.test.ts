// @vitest-environment node
import {describe, expect, it} from 'vitest'
import {isSrsScheduleMarkerOnly, srsScheduleMarkerResidue} from '../srsMarkers'

const MARKER = '[[January 6th, 2026]] [[[[interval]]:2]] [[[[factor]]:2.5]]'

describe('srsScheduleMarkerResidue', () => {
  // The fuzz suite's plain words are letters, so it never puts punctuation
  // right before a tag.
  it('keeps punctuation that directly precedes a tag', () => {
    expect(srsScheduleMarkerResidue(`${MARKER} (#tag`)).toBe('(')
    expect(isSrsScheduleMarkerOnly(`${MARKER} (#tag`)).toBe(false)
  })
})
