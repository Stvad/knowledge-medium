// @vitest-environment node
/**
 * Fuzz suite for the marker-only test in `../srsMarkers.ts`. See
 * `src/test/fuzz.ts` for smoke/deep tier mechanics and `docs/fuzzing.md` for
 * conventions.
 *
 * The planner (`plan.ts`, `buildBlock`) moves a child's Roam SRS schedule
 * onto its PARENT when `findPromotedSrsScheduleInChildren` calls the child
 * marker-only, and then withholds the child's own schedule
 * (`ownSrsApplies = … && !isSrsScheduleMarkerOnly(rawContent)`). So the
 * consumer needs one thing true: a block is marker-only exactly when nothing
 * but SRS markup and other non-text markup is left once that markup is cut —
 * otherwise the wrong block becomes the card.
 *
 * Each case is BUILT from a known marker (`[[<daily page>]]`,
 * `[[[[interval]]:n]]`, `[[[[factor]]:n]]`, optional ` * ` review stars), a
 * known set of non-text markup tokens the residue strips (page refs — flat
 * and NESTED, `#tag`, `#[[page]]`, stars; `srsScheduleMarkerResidue`,
 * srsMarkers.ts:104-111), and a known list of plain words, shuffled together
 * with whitespace between tokens. Whether real text exists, and what it is,
 * is therefore known without consulting the code:
 *
 * 1. The residue is exactly the plain words, in content order, single-space
 *    separated: every other token is markup the residue removes whole, and
 *    whitespace collapses (srsMarkers.ts:110). In particular a word is never
 *    eaten by the removal of a neighbouring nested ref (`removePageRefs`
 *    slices with indices from `parseRoamImportReferences`, which reports
 *    the outer AND inner span of a nested ref).
 * 2. `isSrsScheduleMarkerOnly` holds iff there are no plain words (the
 *    marker always extracts, srsMarkers.ts:113-115).
 * 3. `findPromotedSrsScheduleInChildren` promotes the child — with the
 *    generated interval and factor — iff it has no plain words.
 *
 * Plain words and tag/ref names are lowercase ASCII letters, so none is a
 * TODO/DONE marker (`todo.ts`) or a daily-page title; a `#[[…]]` page never
 * holds a nested ref or a date (both are separate shapes, outside this
 * suite's scope).
 */
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import {fuzzParams, fuzzTestTimeout} from '@/test/fuzz'
import {
  findPromotedSrsScheduleInChildren,
  isSrsScheduleMarkerOnly,
  srsScheduleMarkerResidue,
} from '../srsMarkers'

const WORKSPACE_ID = '00000000-0000-4000-8000-000000000001'

const MONTHS = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December',
]
const ordinal = (day: number): string => {
  if (day >= 11 && day <= 13) return 'th'
  return ({1: 'st', 2: 'nd', 3: 'rd'} as Record<number, string>)[day % 10] ?? 'th'
}
const pad = (n: number) => String(n).padStart(2, '0')

/** A daily-page title in either form `parseLiteralDailyPageTitle` accepts. */
const dateTitleArb = fc.record({
  year: fc.integer({min: 1990, max: 2040}),
  month: fc.integer({min: 1, max: 12}),
  day: fc.integer({min: 1, max: 28}),
  iso: fc.boolean(),
}).map(({year, month, day, iso}) => iso
  ? `${year}-${pad(month)}-${pad(day)}`
  : `${MONTHS[month - 1]} ${day}${ordinal(day)}, ${year}`)

const numberTextArb = fc.tuple(
  fc.integer({min: 0, max: 999}),
  fc.option(fc.integer({min: 0, max: 99}), {nil: undefined}),
).map(([whole, frac]) => frac === undefined ? `${whole}` : `${whole}.${frac}`)

const inlinePropArb = (name: 'interval' | 'factor') =>
  fc.tuple(numberTextArb, fc.constantFrom(':', '::'), fc.constantFrom('', ' '))
    .map(([value, colon, space]) => ({
      value: Number.parseFloat(value),
      token: `[[[[${name}]]${colon}${space}${value}]]`,
    }))

const wordArb = fc.stringMatching(/^[a-z]{1,6}$/)

/** Markup `srsScheduleMarkerResidue` strips whole; never real text. */
const markupTokenArb: fc.Arbitrary<string> = fc.oneof(
  wordArb.map(w => `[[${w}]]`),
  fc.tuple(wordArb, wordArb, wordArb, fc.constantFrom(' ', ''))
    .map(([a, b, c, sp]) => `[[${a}${sp}[[${b}]]${sp}${c}]]`),
  fc.tuple(wordArb, wordArb, wordArb, wordArb, wordArb)
    .map(([a, b, c, d, e]) => `[[${a} [[${b} [[${c}]] ${d}]] ${e}]]`),
  fc.tuple(wordArb, dateTitleArb, wordArb).map(([a, date, b]) => `[[${a} [[${date}]] ${b}]]`),
  fc.tuple(wordArb, wordArb).map(([a, b]) => `[[${a}]][[${b}]]`),
  wordArb.map(w => `#${w}`),
  wordArb.map(w => `#[[${w}]]`),
  fc.constant('*'),
)

type Token = {text: string, word: boolean}

const caseArb = (words: fc.Arbitrary<string[]>) => fc.record({
  date: dateTitleArb,
  interval: inlinePropArb('interval'),
  factor: inlinePropArb('factor'),
  stars: fc.integer({min: 0, max: 3}),
  markup: fc.array(markupTokenArb, {maxLength: 5}),
  words,
}).chain(c => {
  const tokens: Token[] = [
    {text: `[[${c.date}]]`, word: false},
    {text: c.interval.token, word: false},
    {text: c.factor.token, word: false},
    ...Array.from({length: c.stars}, () => ({text: '*', word: false})),
    ...c.markup.map(text => ({text, word: false})),
    ...c.words.map(text => ({text, word: true})),
  ]
  return fc.tuple(
    fc.shuffledSubarray(tokens, {minLength: tokens.length, maxLength: tokens.length}),
    fc.array(fc.constantFrom(' ', '  ', '\t', '\n'), {
      minLength: tokens.length + 1,
      maxLength: tokens.length + 1,
    }),
    fc.constantFrom(true, false),
  ).map(([order, seps, padEnds]) => ({
    interval: c.interval.value,
    factor: c.factor.value,
    plainWords: order.filter(t => t.word).map(t => t.text),
    content: (padEnds ? seps[0] : '') +
      order.map((t, i) => (i === 0 ? '' : seps[i]) + t.text).join('') +
      (padEnds ? seps[tokens.length] : ''),
  }))
})

const promote = (content: string) =>
  findPromotedSrsScheduleInChildren([{uid: 'child', string: content}], WORKSPACE_ID, 'parent')

describe('srsMarkers residue fuzz', () => {
  it('marker parts plus non-text markup, in any order, are marker-only and promote', () => {
    fc.assert(fc.property(caseArb(fc.constant([])), ({content, interval, factor}) => {
      expect(srsScheduleMarkerResidue(content)).toBe('')
      expect(isSrsScheduleMarkerOnly(content)).toBe(true)
      const {schedule} = promote(content)
      expect(schedule?.interval).toBe(interval)
      expect(schedule?.factor).toBe(factor)
    }), fuzzParams(200))
  }, fuzzTestTimeout())

  it('every plain word survives in the residue, so the block is not marker-only', () => {
    fc.assert(fc.property(
      caseArb(fc.array(wordArb, {minLength: 1, maxLength: 4})),
      ({content, plainWords}) => {
        expect(srsScheduleMarkerResidue(content)).toBe(plainWords.join(' '))
        expect(isSrsScheduleMarkerOnly(content)).toBe(false)
        expect(promote(content).schedule).toBeUndefined()
      },
    ), fuzzParams(200))
  }, fuzzTestTimeout())
})
