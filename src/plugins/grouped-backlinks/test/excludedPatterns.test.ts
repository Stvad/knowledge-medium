import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { EMPTY_GROUPED_BACKLINKS_CONFIG, INITIAL_GROUPED_BACKLINKS_CONFIG } from '../config.ts'
import { buildGroupedBacklinks } from '../grouping.ts'

const groupLabels = (labels: readonly string[], excludedPatterns: string[]): string[] =>
  buildGroupedBacklinks({
    targetIds: ['target'],
    sourceOrder: ['source'],
    candidates: labels.map((groupLabel, i) => ({sourceId: 'source', groupId: `field:${i}`, groupLabel, kind: 'field'})),
    groupingConfig: {...EMPTY_GROUPED_BACKLINKS_CONFIG, excludedPatterns},
  }).filter(group => !group.fallback).map(group => group.label)

describe('excluded patterns', () => {
  it('matches a backtracking pattern in linear time', () => {
    // Through RegExp this label measures over 3s, and each further character doubles it.
    const label = `${'a'.repeat(30)}!`
    const started = performance.now()
    expect(groupLabels([label], ['^(\\w+\\s?)*$'])).toEqual([label])
    expect(performance.now() - started).toBeLessThan(1000)
  }, 60_000)

  it('ignores a pattern it cannot run and applies the others', () => {
    expect(groupLabels(['draft', 'final', 'other'], ['(', '(?=fin)final', '(o)ther\\1', '^draft$'])).toEqual(['final', 'other'])
  })

  it.each([
    ['a no-break space', '^a\\sb$', 'a\u00a0b'],
    ['an escaped code point', '^\\u0041$', 'A'],
    ['a named group', '^(?<year>\\d{4})$', '2026'],
  ])('reads JavaScript syntax: %s', (_what, pattern, label) => {
    expect(groupLabels([label, 'kept'], [pattern])).toEqual(['kept'])
  })

  it('applies the shipped patterns exactly as RegExp does', () => {
    const shipped = INITIAL_GROUPED_BACKLINKS_CONFIG.excludedPatterns
    const piece = fc.constantFrom(
      '[[factor]]:', '[[interval]]:', '[[factor]', ' ', '\n', '\r', '\u2028', 'x', '2026-01-31', '2026', '-01', '-', '٣',
      'January', 'april', ' 3', '31', 'st', 'nd', 'rd', 'th', ', ', '2026', '2.5', '1',
    )
    const label = fc.oneof(
      fc.array(piece, {maxLength: 6}).map(parts => parts.join('')),
      fc.tuple(fc.constantFrom('January', 'May', 'may'), fc.nat({max: 99}), fc.constantFrom('st', 'nd', 'rd', 'th', 'x'), fc.nat({max: 9999}))
        .map(([month, day, suffix, year]) => `${month} ${day}${suffix}, ${year}`),
    ).filter(text => text.trim() !== '')
    fc.assert(fc.property(fc.constantFrom(...shipped), label, (pattern, text) => {
      expect(groupLabels([text], [pattern])).toEqual(new RegExp(pattern).test(text) ? [] : [text])
    }), fuzzParams(1000))
    for (const text of ['[[factor]]:2.5', '[[interval]]:4', '2026-01-31', 'January 31st, 2026']) {
      expect(groupLabels([text], shipped)).toEqual([])
    }
  }, fuzzTestTimeout())
})
