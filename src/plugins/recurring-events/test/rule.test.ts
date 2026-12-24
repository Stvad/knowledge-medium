// @vitest-environment node
import { describe, expect, it } from 'vitest'
import { nextOccurrence, parseRule } from '../rule.ts'

const next = (rule: string, from: string): string | null => {
  const parsed = parseRule(rule)
  if (!parsed) throw new Error(`unparsed: ${rule}`)
  return nextOccurrence(parsed, from)
}

describe('nextOccurrence', () => {
  it.each([
    // The day itself counts; the day after rolls to the next period.
    ['yearly on Mar 12', '2027-03-12', '2027-03-12'],
    ['yearly on Mar 12', '2027-03-13', '2028-03-12'],
    ['yearly on Feb 29', '2027-01-01', '2027-02-28'],
    ['yearly on Feb 29', '2028-01-01', '2028-02-29'],
    ['yearly on Feb 29', '2027-03-01', '2028-02-29'],
    ['monthly on 1', '2026-12-02', '2027-01-01'],
    ['monthly on 31', '2027-02-01', '2027-02-28'],
    ['monthly on 31', '2027-04-30', '2027-04-30'],
    ['weekly on Wed', '2026-12-23', '2026-12-23'],
    ['weekly on Wed', '2026-12-24', '2026-12-30'],
    ['every 6 weeks from 2026-03-02', '2026-03-02', '2026-03-02'],
    ['every 6 weeks from 2026-03-02', '2026-03-03', '2026-04-13'],
    ['every 10 days from 2026-12-25', '2027-01-05', '2027-01-14'],
    // Before the start there is nothing until the start.
    ['every 6 weeks from 2026-03-02', '2025-01-01', '2026-03-02'],
    // Months count from the start, so a clamped month doesn't shorten the rest.
    ['every 1 month from 2027-01-31', '2027-02-01', '2027-02-28'],
    ['every 1 month from 2027-01-31', '2027-03-01', '2027-03-31'],
    ['every 2 months from 2027-06-15', '2027-01-01', '2027-06-15'],
    ['every 2 years from 2024-02-29', '2024-03-01', '2026-02-28'],
  ])('%s, from %s: %s', (rule, from, expected) => {
    expect(next(rule, from)).toBe(expected)
  })

  it('stops at the last day a daily note can have', () => {
    expect(next('yearly on Mar 12', '9999-03-13')).toBeNull()
  })
})

describe('parseRule', () => {
  it.each([
    ['  Yearly  on  march 12th ', 'yearly on Mar 12'],
    ['weekly on wednesday', 'weekly on Wed'],
    ['monthly on 1st', 'monthly on 1'],
    ['every week from 2026-03-02', 'every 1 week from 2026-03-02'],
  ])('reads %j as %j', (loose, strict) => {
    expect(parseRule(loose)).toEqual(parseRule(strict))
    expect(parseRule(strict)).not.toBeNull()
  })

  it.each([
    '', 'yearly', 'yearly on Mar', 'yearly on Feb 30', 'yearly on Ma 12', 'monthly on 0', 'monthly on 32',
    'weekly on Someday', 'every 0 weeks from 2026-03-02', 'every 6 weeks', 'every 6 weeks from 2026-02-30',
    'yearly on Mar 12 and Apr 3', 'yearly on Mar 0', 'monthly on 1 and 15', 'weekly on Wed or Thu',
    'not yearly on Mar 12', 'not monthly on 1', 'not weekly on Wed', 'not every 2 days from 2026-03-02',
  ])('refuses %j', text => {
    expect(parseRule(text)).toBeNull()
  })
})
