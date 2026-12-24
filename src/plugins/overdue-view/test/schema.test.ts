// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { effectiveSince, overdueDays } from '../schema.ts'

describe('overdueDays', () => {
  it('excludes today and crosses months', () => {
    expect(overdueDays('2026-10-30', '2026-11-02')).toEqual(['2026-10-30', '2026-10-31', '2026-11-01'])
  })
  it('is empty from today on', () => {
    expect(overdueDays('2026-12-23', '2026-12-23')).toEqual([])
    expect(overdueDays('2027-01-01', '2026-12-23')).toEqual([])
  })
})

describe('effectiveSince', () => {
  const view = {createdAt: new Date(2026, 11, 23, 12).getTime()}
  it('is the chosen day', () => {
    expect(effectiveSince('2026-11-02', view)).toBe('2026-11-02')
  })
  it('counts from the day the view was created when none is chosen, or it is no usable day', () => {
    for (const since of ['', 'soon', '2026-02-31', '0002-01-01']) expect(effectiveSince(since, view), since).toBe('2026-10-24')
  })
  it('goes no further back than the earliest usable day when the creation time is unknown', () => {
    expect(effectiveSince('', {createdAt: 0})).toBe('2000-01-01')
  })
})
