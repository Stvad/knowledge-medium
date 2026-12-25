// @vitest-environment node
/**
 * Fuzz: `parseRule` and `nextOccurrence` against `ruleOracle.ts`, which walks
 * the calendar one day at a time. See `src/test/fuzz.ts` for tiers and
 * `docs/fuzzing.md` for conventions.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import { nextOccurrence, parseRule } from '../rule.ts'
import {
  daysInMonth, firstDayFrom, isoOf, MONTH_NAMES, ruleText, toMs, WEEKDAY_NAMES, type RuleSpec,
} from './ruleOracle.ts'

const dayBetween = (first: string, last: string): fc.Arbitrary<string> =>
  fc.integer({min: toMs(first) / 86_400_000, max: toMs(last) / 86_400_000}).map(n => isoOf(n * 86_400_000))

const ruleArb: fc.Arbitrary<RuleSpec> = fc.oneof(
  fc.record({kind: fc.constant('yearly' as const), month: fc.nat(11), day: fc.integer({min: 1, max: 31})})
    // A leap year holds every day a rule can name.
    .filter(({month, day}) => day <= daysInMonth(2000, month)),
  fc.record({kind: fc.constant('monthly' as const), day: fc.integer({min: 1, max: 31})}),
  fc.record({kind: fc.constant('weekly' as const), weekday: fc.nat(6)}),
  fc.record({
    kind: fc.constant('every' as const),
    count: fc.integer({min: 1, max: 14}),
    unit: fc.constantFrom('day' as const, 'week' as const, 'month' as const, 'year' as const),
    from: dayBetween('2020-01-01', '2032-12-31'),
  }),
)

/** Mostly near the series starts, with some at the end of the calendar. */
const fromArb = fc.oneof(
  {weight: 9, arbitrary: dayBetween('2018-01-01', '2036-12-31')},
  {weight: 1, arbitrary: dayBetween('9999-06-01', '9999-12-31')},
)

/** The same rule as a person might type it. */
const spellingArb = fc.record({
  abbreviate: fc.integer({min: 3, max: 9}),
  ordinal: fc.constantFrom('', 'st', 'nd', 'rd', 'th'),
  upper: fc.boolean(),
  gap: fc.constantFrom(' ', '  ', '\t'),
  one: fc.boolean(),
})

const spell = (rule: RuleSpec, {abbreviate, ordinal, upper, gap, one}: typeof spellingArb extends fc.Arbitrary<infer T> ? T : never): string => {
  const words = ((): string[] => {
    switch (rule.kind) {
      case 'yearly': return ['yearly', 'on', MONTH_NAMES[rule.month]!.slice(0, abbreviate), `${rule.day}${ordinal}`]
      case 'monthly': return ['monthly', 'on', `${rule.day}${ordinal}`]
      case 'weekly': return ['weekly', 'on', WEEKDAY_NAMES[rule.weekday]!.slice(0, abbreviate)]
      case 'every': return ['every', ...(rule.count === 1 && one ? [] : [`${rule.count}`]),
        `${rule.unit}${rule.count === 1 ? '' : 's'}`, 'from', rule.from]
      case 'unreadable': return [rule.text]
    }
  })()
  const text = ` ${words.join(gap)} `
  return upper ? text.toUpperCase() : text
}

describe('fuzz: recurrence rules', () => {
  const reached = {lastDayOfShortMonth: 0, beforeSeriesStart: 0, pastTheCalendar: 0}

  it('names the first day the words name, however they are typed', () => {
    fc.assert(fc.property(ruleArb, spellingArb, fromArb, (rule, spelling, from) => {
      const text = spell(rule, spelling)
      const parsed = parseRule(text)
      expect(parsed, text).not.toBeNull()
      expect(parsed).toEqual(parseRule(ruleText(rule)))
      const expected = firstDayFrom(rule, from)
      expect(nextOccurrence(parsed!, from), `${text} from ${from}`).toBe(expected)

      if (expected === null) reached.pastTheCalendar++
      else {
        const wanted = rule.kind === 'yearly' || rule.kind === 'monthly' ? rule.day
          : rule.kind === 'every' && (rule.unit === 'month' || rule.unit === 'year') ? Number(rule.from.slice(8)) : 0
        if (Number(expected.slice(8)) < wanted) reached.lastDayOfShortMonth++
        if (rule.kind === 'every' && from < rule.from) reached.beforeSeriesStart++
      }
    }), fuzzParams(150))
    if (isSmokeTier()) expect(Object.entries(reached).filter(([, times]) => times === 0)).toEqual([])
  }, fuzzTestTimeout())

  it('refuses a rule that names no day or counts nothing', () => {
    const unreadable = fc.oneof(
      fc.tuple(ruleArb, fc.constantFrom('not ', 'on ', 'x')).map(([rule, lead]) => `${lead}${ruleText(rule)}`),
      fc.tuple(ruleArb, fc.constantFrom(' and 2', ' or so', ',')).map(([rule, tail]) => `${ruleText(rule)}${tail}`),
      fc.integer({min: 32, max: 99}).map(day => `monthly on ${day}`),
      fc.nat(11).map(month => `yearly on ${MONTH_NAMES[month]} ${daysInMonth(2000, month) + 1}`),
      fc.constantFrom('day', 'week', 'month', 'year').map(unit => `every 0 ${unit}s from 2026-03-02`),
      fc.constantFrom('2027-02-29', '2027-04-31', '2027-13-01', 'tomorrow').map(from => `every 2 days from ${from}`),
    )
    fc.assert(fc.property(unreadable, text => {
      expect(parseRule(text)).toBeNull()
    }), fuzzParams(60))
  }, fuzzTestTimeout())
})
