// @vitest-environment node
/**
 * Fuzz suite for the page-token readers in `../properties.ts`. See
 * `src/test/fuzz.ts` for smoke/deep tier mechanics and `docs/fuzzing.md` for
 * conventions.
 *
 * What the importer needs from them: a `[[a]], [[b]]` value becomes exactly
 * those pages (`explodePageTokens`, the refList conversion, `page_alias`), a
 * value with anything else in it stays whole, every page a value links gets a
 * seat (`collectAliases*`), and only a value that is exactly one markdown link
 * is replaced by its destination.
 *
 * Page names and links are BUILT, so what a value holds is known without
 * consulting the parser: a name is a tree of bracket-free text, balanced
 * `[x]` groups and nested `[[name]]` links.
 */
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import {fuzzParams, fuzzTestTimeout, isSmokeTier} from '@/test/fuzz'
import {utf16UnitArb} from '@/test/arbitraries/utf16'
import {
  collectAliasesFromPropertyValues,
  collectAliasesFromRoamSemanticRefListProperties,
  collectAliasesFromRoamSemanticRefListValue,
  collectPageAliases,
  explodePageTokens,
  nonStandardPageAliasValues,
  normalizeRoamPropertyValue,
  parsePageTokenList,
  ROAM_ISA_PROP,
  ROAM_PAGE_ALIAS_PROP,
} from '../properties'

const textUnitArb = (excluded: string): fc.Arbitrary<string> =>
  fc.oneof(
    {weight: 3, arbitrary: fc.constantFrom(
      'a', 'b', 'Z', '1', ' ', ',', ';', '#', '(', ')', '`', '"', "'", '!', ':', '/', '\\', '\n', 'é', '😀',
    )},
    {weight: 1, arbitrary: utf16UnitArb},
  ).filter(unit => !excluded.includes(unit))

const textArb = (excluded: string, minLength: number, maxLength = 5) =>
  fc.string({unit: textUnitArb(excluded), minLength, maxLength})

// ──── Page names ────

interface Name {
  text: string
  /** Every `[[…]]` nested inside `text`, at any depth. */
  inner: string[]
}

const plainPieceArb: fc.Arbitrary<Name> =
  textArb('[]', 1).map(text => ({text, inner: []}))
const groupPieceArb: fc.Arbitrary<Name> =
  textArb('[]', 1).map(text => ({text: `[${text}]`, inner: []}))

const nameArb = (depth: number): fc.Arbitrary<Name> => {
  const pieces = [
    {weight: 4, arbitrary: plainPieceArb},
    {weight: 1, arbitrary: groupPieceArb},
  ]
  if (depth > 0) {
    // The `#` spelling is a tag inside the name, which the hashtag rewrite
    // must leave as written, along with any tag after it.
    pieces.push({
      weight: 2,
      arbitrary: fc.tuple(
        fc.constantFrom('', ' #'),
        nameArb(depth - 1),
        fc.constantFrom('', ' #t'),
      ).map(([hash, child, tail]) => ({
        text: `${hash}[[${child.text}]]${tail}`,
        inner: [child.text, ...child.inner],
      })),
    })
  }
  return fc.array(fc.oneof(...pieces), {minLength: 1, maxLength: 3}).map(parts => ({
    text: parts.map(p => p.text).join(''),
    inner: parts.flatMap(p => p.inner),
  }))
}

const separatorArb = fc.string({
  unit: fc.constantFrom(' ', ',', ';', '\t', '\n', '\r', '\u00a0', '\u2028', '\ufeff'),
  maxLength: 3,
})

interface TokenList {
  value: string
  names: Name[]
  /** Offsets in `value` where each gap begins (before, between, after). */
  gaps: number[]
}

const tokenListArb = (minLength: number): fc.Arbitrary<TokenList> =>
  fc.array(fc.tuple(separatorArb, nameArb(2)), {minLength, maxLength: 4}).chain(entries =>
    separatorArb.map(tail => {
      let value = ''
      const gaps: number[] = []
      for (const [separator, name] of entries) {
        gaps.push(value.length)
        value += `${separator}[[${name.text}]]`
      }
      gaps.push(value.length)
      return {value: value + tail, names: entries.map(([, name]) => name), gaps}
    }))

const allAliases = (names: readonly Name[]): string[] =>
  names.flatMap(name => [name.text, ...name.inner])

const unique = (values: readonly string[]) => [...new Set(values)]
const sorted = (values: readonly string[]) => [...values].sort()

/** Holds a non-separator and cannot open a link. */
const proseArb = fc.tuple(
  separatorArb,
  fc.string({
    unit: fc.constantFrom('a', 'and', 'é', '|', '.', '#', '!', '-', '"', '/', '(', ')', '*', ']', ']]', '\\', '\u200b', '\u0085'),
    minLength: 1,
    maxLength: 4,
  }),
  separatorArb,
).map(parts => parts.join(''))

describe('roam page-token lists', () => {
  it('reads a list of page links back as exactly those pages', () => {
    const seen = {list: 0, nested: 0, group: 0, abutting: 0}
    fc.assert(
      fc.property(tokenListArb(1), ({value, names}) => {
        const aliases = names.map(n => n.text)
        if (names.length > 1) seen.list++
        if (names.some(n => n.inner.length > 0)) seen.nested++
        if (names.some(n => n.text.endsWith(']'))) seen.group++
        if (value.includes(']][[')) seen.abutting++

        expect(parsePageTokenList(value)?.map(t => t.alias)).toEqual(aliases)

        const exploded = explodePageTokens(value)
        if (names.length === 1) {
          expect(exploded).toBeNull()
        } else {
          expect(exploded).toEqual(aliases.map(a => `[[${a}]]`))
          // Each item is stored on its own and re-read by the refList conversion.
          expect(exploded!.map(item => parsePageTokenList(item)?.map(t => t.alias)))
            .toEqual(aliases.map(a => [a]))
        }

        const bag = {[ROAM_PAGE_ALIAS_PROP]: value}
        expect(collectPageAliases(bag)).toEqual(unique(aliases))
        expect(nonStandardPageAliasValues(bag)).toEqual([])
        expect(normalizeRoamPropertyValue(value)).toBe(value)
      }),
      fuzzParams(300),
    )
    if (!isSmokeTier()) return
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('refuses a value holding anything besides links and separators', () => {
    fc.assert(
      fc.property(tokenListArb(1), proseArb, fc.nat(), ({value, gaps}, prose, pick) => {
        const at = gaps[pick % gaps.length]
        const dirty = value.slice(0, at) + prose + value.slice(at)

        expect(parsePageTokenList(dirty)).toBeNull()
        expect(explodePageTokens(dirty)).toBeNull()
        // Reported whole, not partly read.
        const bag = {[ROAM_PAGE_ALIAS_PROP]: dirty}
        expect(collectPageAliases(bag)).toEqual([])
        expect(nonStandardPageAliasValues(bag)).toEqual([dirty.trim()])
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())

  it('reads separators alone as no list at all', () => {
    fc.assert(
      fc.property(fc.array(separatorArb, {maxLength: 3}).map(parts => parts.join('')), value => {
        expect(parsePageTokenList(value)).toBeNull()
        expect(nonStandardPageAliasValues({[ROAM_PAGE_ALIAS_PROP]: value}))
          .toEqual(value.trim() ? [value.trim()] : [])
      }),
      fuzzParams(100),
    )
  }, fuzzTestTimeout())

  it('collects every page a property value links, at any nesting depth', () => {
    const mixedArb = fc.array(
      fc.oneof(
        nameArb(2).map(name => ({text: `[[${name.text}]]`, names: [name]})),
        textArb('[]', 0, 8).map(text => ({text, names: [] as Name[]})),
      ),
      {maxLength: 5},
    ).map(parts => ({
      value: parts.map(p => p.text).join(''),
      aliases: allAliases(parts.flatMap(p => p.names)),
    }))
    const valueArb = fc.oneof(
      {weight: 3, arbitrary: mixedArb},
      {weight: 1, arbitrary: fc.array(mixedArb, {maxLength: 3}).map(items => ({
        value: items.map(i => i.value),
        aliases: items.flatMap(i => i.aliases),
      }))},
      {weight: 1, arbitrary: fc.integer().map(n => ({value: n, aliases: [] as string[]}))},
    )
    let linked = 0
    fc.assert(
      fc.property(fc.array(valueArb, {maxLength: 4}), values => {
        const bag = Object.fromEntries(values.map((v, i) => [`roam:key${i}`, v.value]))
        const expected = unique(values.flatMap(v => v.aliases))
        if (expected.length > 0) linked++
        expect(sorted(collectAliasesFromPropertyValues(bag))).toEqual(sorted(expected))
      }),
      fuzzParams(200),
    )
    if (!isSmokeTier()) return
    expect(linked).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('collects every page a semantic ref-list value links', () => {
    let hashed = 0
    fc.assert(
      fc.property(tokenListArb(1), tokenListArb(1), (isa, pageAlias) => {
        const bag = {[ROAM_ISA_PROP]: isa.value, [ROAM_PAGE_ALIAS_PROP]: [pageAlias.value]}
        if (isa.value.includes('#')) hashed++
        expect(sorted(collectAliasesFromRoamSemanticRefListProperties(bag)))
          .toEqual(sorted(unique([...allAliases(isa.names), ...allAliases(pageAlias.names)])))
        expect(collectAliasesFromRoamSemanticRefListValue(isa.value))
          .toEqual(unique(isa.names.map(n => n.text)))
      }),
      fuzzParams(200),
    )
    if (!isSmokeTier()) return
    expect(hashed).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})

// ──── Markdown links ────

/** Label text: no bare `]`, and a backslash only as a full escape pair. */
const labelArb = fc.array(
  fc.oneof(
    {weight: 4, arbitrary: textUnitArb(']\\')},
    {weight: 1, arbitrary: fc.constantFrom('\\]', '\\[', '\\\\', '[', '(', ')')},
  ),
  {maxLength: 6},
).map(parts => parts.join(''))

/** Destination with balanced parentheses, nested or escaped. */
const destinationArb: fc.Arbitrary<string> = fc.letrec<{node: string}>(tie => ({
  node: fc.array(
    fc.oneof(
      {depthSize: 'small', withCrossShrink: true},
      {weight: 5, arbitrary: textUnitArb('()\\')},
      {weight: 1, arbitrary: fc.constantFrom('\\(', '\\)', '\\\\', '[', ']')},
      {weight: 1, arbitrary: tie('node').map(inner => `(${inner})`)},
    ),
    {maxLength: 5},
  ).map(parts => parts.join('')),
})).node

const paddingArb = fc.string({unit: fc.constantFrom(' ', '\n', '\t'), maxLength: 2})

const linkArb = fc.record({label: labelArb, destination: destinationArb})
  .map(({label, destination}) => ({text: `[${label}](${destination})`, destination}))

describe('normalizeRoamPropertyValue', () => {
  it('replaces a value that is exactly one markdown link with its destination', () => {
    let nested = 0
    fc.assert(
      fc.property(linkArb, paddingArb, paddingArb, ({text, destination}, before, after) => {
        const value = before + text + after
        if (destination.includes('(')) nested++
        expect(normalizeRoamPropertyValue(value)).toBe(destination.trim() || value)
      }),
      fuzzParams(300),
    )
    if (!isSmokeTier()) return
    expect(nested).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('keeps a value with anything besides that one link', () => {
    const variantArb = fc.oneof(
      // `!` also turns the link into an image.
      fc.tuple(fc.constantFrom('!', 'see ', 'a'), linkArb).map(([p, l]) => p + l.text),
      fc.tuple(linkArb, fc.constantFrom('.', ' x', ')', ']]', ', b'))
        .map(([l, s]) => l.text + s),
      fc.tuple(linkArb, fc.constantFrom('', ' ', ' and '), linkArb)
        .map(([a, sep, b]) => a.text + sep + b.text),
      // Something between the label and the destination.
      fc.tuple(labelArb, fc.constantFrom(' ', 'x', ':'), destinationArb)
        .map(([label, between, destination]) => `[${label}]${between}${destination})`),
      // Unclosed destination.
      linkArb.map(l => l.text.slice(0, -1)),
    )
    fc.assert(
      fc.property(variantArb, value => {
        expect(normalizeRoamPropertyValue(value)).toBe(value)
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())

  it('never throws, and only ever keeps or cuts the value', () => {
    const saladArb = fc.string({
      unit: fc.oneof(fc.constantFrom('[', ']', '(', ')', '\\', ' ', 'a'), utf16UnitArb),
      maxLength: 24,
    })
    fc.assert(
      fc.property(saladArb, value => {
        const out = normalizeRoamPropertyValue(value)
        expect(value.includes(out)).toBe(true)
        if (out !== value) expect(value.trim().startsWith('[') && value.trim().endsWith(')')).toBe(true)
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())
})
