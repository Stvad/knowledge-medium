// @vitest-environment node
/**
 * Fuzz suite for `rewriteWikilinksMulti` (referenceParser.ts), the one-pass
 * multi-alias rewriter the rename processor uses when one commit renames
 * several blocks at once (renameProcessor.ts `applyPlan`).
 *
 * What a consumer needs true, and the oracle for each:
 *
 * 1. With SEVERAL entries every ORIGINAL span is the target of at most one
 *    rewrite, nothing outside the replaced spans
 *    changes, and every candidate span not swallowed by an enclosing
 *    replaced span IS replaced. The oracle states that declaratively from
 *    `parseReferences(input)` alone: the candidates are marks whose alias is
 *    a key (minus `![[…]]` embeds for a `skipEmbeds` entry); the replaced
 *    set is the candidates no other candidate encloses; the expected output
 *    splices each one's literal text in, parted from a display before it where
 *    the two would join ({@link mustPartFromDisplay}). It shares neither the
 *    cursor-skip loop nor `spliceFor`. Pinned entries (`pinnedTargetId`) are out of
 *    scope: their wrapper splice re-renders the author's display text,
 *    which this oracle cannot say; example tests in `referenceParser.test.ts`
 *    cover them.
 *
 * 2. A rename never deletes or retargets an UNRELATED link: every input mark
 *    disjoint from all replaced spans parses back out of the output with the
 *    same alias. Read from `parseReferences(output)`. Restricted to DISJOINT
 *    marks on purpose — a mark ENCLOSING a replaced span legitimately changes
 *    alias (`[[o [[α]] t]]` → `[[o [[β]] t]]`, Roam's nested-title
 *    semantics) and one INSIDE a replaced span is legitimately consumed with
 *    it, so "every non-key alias is unchanged" is false by design. Drawn as the
 *    rename processor calls it: a wikilink to a new name, with a pin to fall
 *    back to. Without the pin a misread new name can take a neighbour's closers.
 *
 * Identity when no key occurs is a case of property 1 (the replaced set is
 * empty); the generators draw keys that are absent often enough to hit it.
 *
 * String units: plain UTF-16 code units. The parser and the rewriters index
 * by code unit and treat nothing outside `[`, `]`, `(`, `)`, `!` specially,
 * so astral characters add no reachable branch here.
 */
import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import {
  parseReferences,
  renderWikilink,
  rewriteWikilinksMulti,
  type ParsedReference,
  type WikilinkRewrite,
} from '../referenceParser'
import { mustPartFromDisplay } from './spliceOracle'

/** Small, overlapping alias pool so keys collide with content often. Brackets
 *  and `$&` inside aliases exercise `renderWikilink`'s escaping and the
 *  parser's bracket-balance closer. */
const ALIASES = ['a', 'b', 'a b', 'ab', 'Book of [x]', 'x [y', '$&', 'c]', '[[q]]'] as const

const aliasArb = fc.constantFrom(...ALIASES)

const render = (alias: string): string => renderWikilink(alias) ?? alias

const wordArb = fc.constantFrom('o', 'tail', 'p q', '', 'z')

/** A wikilink token, possibly nested (`[[o [[a]] tail]]`), possibly an embed
 *  (`![[a]]`) or a `[display]([[a]])` / `![display]([[a]])` wrapper. */
const tokenArb: fc.Arbitrary<string> = fc.letrec<{tok: string}>(tie => ({
  tok: fc.oneof(
    {depthSize: 'small', withCrossShrink: true},
    {arbitrary: aliasArb.map(render), weight: 5},
    {
      arbitrary: fc.tuple(wordArb, tie('tok'), wordArb).map(([l, t, r]) => `[[${l} ${t} ${r}]]`),
      weight: 2,
    },
    {arbitrary: tie('tok').map(t => `!${t}`), weight: 1},
    {arbitrary: fc.tuple(fc.constantFrom('', 'd', 'see it'), aliasArb).map(([d, a]) => `[${d}](${render(a)})`), weight: 2},
    {arbitrary: fc.tuple(fc.constantFrom('', 'img'), aliasArb).map(([d, a]) => `![${d}](${render(a)})`), weight: 1},
  ),
})).tok

/** Interleaving salad: grammar meta tokens adjacent to wikilinks are what make
 *  spans abut, absorb closers, or sit right after a `](`. */
const saladArb = fc.oneof(
  fc.constantFrom('[[', ']]', '[', ']', '(', ')', '](', '!', '$&', '$1', ' ', '\n', 'txt'),
  fc.string({maxLength: 4}),
)

const contentArb = fc
  .array(fc.oneof({arbitrary: tokenArb, weight: 3}, {arbitrary: saladArb, weight: 2}), {maxLength: 10})
  .map(parts => parts.join(''))

/** Keys drawn from the pool AND from the aliases actually present in the
 *  content, so nested outer aliases (`o [[a]] tail`) become keys too. */
const keysFor = (content: string): fc.Arbitrary<string[]> => {
  const present = [...new Set(parseReferences(content).map(m => m.alias))]
  const keyArb = present.length > 0 ? fc.oneof(aliasArb, fc.constantFrom(...present)) : aliasArb
  return fc.uniqueArray(keyArb, {minLength: 1, maxLength: 4})
}

/** Replacement text for property 1: mostly a wikilink to another key (the
 *  chaining hazard), else a `$`-pattern, empty, or salad. */
const textFor = (keys: readonly string[]): fc.Arbitrary<string> =>
  fc.oneof(
    {arbitrary: fc.constantFrom(...keys).map(render), weight: 4},
    {arbitrary: fc.constantFrom('$&', "$'", '$`', '$1', ''), weight: 1},
    {arbitrary: saladArb, weight: 1},
  )

/** New names no other link in the content can have, so a lost link is not
 *  mistaken for one the rewrite wrote. */
const NEW_NAMES = ['new', 'new b', 'new [x]', '[new] b', '[[new]]', 'o [[new]] z', '[ [new] ]', 'new [0, 1)'] as const
const pinIfMisread = {label: 'new', targetId: 'cccccccc-1111-4111-8111-111111111111'}

const newNameArb: fc.Arbitrary<WikilinkRewrite> = fc.constantFrom(...NEW_NAMES)
  .map(name => ({text: renderWikilink(name)!, pinIfMisread}))

const multiCaseArbWith = (rewriteFor: (keys: readonly string[]) => fc.Arbitrary<WikilinkRewrite>) =>
  contentArb.chain(content =>
    keysFor(content).chain(keys =>
      fc
        .tuple(...keys.map(() => rewriteFor(keys)))
        .map(rewrites => ({
          content,
          map: new Map<string, WikilinkRewrite>(keys.map((k, i) => [k, rewrites[i]])),
        })),
    ),
  )

const multiCaseArb = multiCaseArbWith(keys => fc.record({text: textFor(keys), skipEmbeds: fc.boolean()}))
const renameCaseArb = multiCaseArbWith(() => newNameArb)

const encloses = (outer: ParsedReference, inner: ParsedReference): boolean =>
  outer !== inner && outer.startIndex <= inner.startIndex && inner.endIndex <= outer.endIndex

/** The spans a non-pinned multi-rewrite must replace, stated from the INPUT's
 *  parse: candidate marks (alias is a key; an embed is not a candidate for a
 *  `skipEmbeds` entry) that no other candidate encloses. */
const replacedSpans = (content: string, map: ReadonlyMap<string, WikilinkRewrite>): ParsedReference[] => {
  const marks = parseReferences(content)
  const candidates = marks.filter(m => {
    const rw = map.get(m.alias)
    if (rw === undefined) return false
    return !(rw.skipEmbeds && m.startIndex > 0 && content[m.startIndex - 1] === '!')
  })
  return candidates
    .filter(m => !candidates.some(o => encloses(o, m)))
    .sort((x, y) => x.startIndex - y.startIndex)
}

/** The expected output, and where each replacement text lands in it. */
const spliced = (content: string, map: ReadonlyMap<string, WikilinkRewrite>) => {
  const regions: Array<{startIndex: number; endIndex: number}> = []
  let output = ''
  let cursor = 0
  for (const span of replacedSpans(content, map)) {
    // Disjointness of the oracle's own set: a guard on the oracle, not
    // on the code under test.
    expect(span.startIndex).toBeGreaterThanOrEqual(cursor)
    const {text} = map.get(span.alias)!
    const before = content.slice(0, span.startIndex)
    const parted = mustPartFromDisplay({before, alias: span.alias, after: content.slice(span.endIndex), text})
    output += parted ? `${content.slice(cursor, span.startIndex - 1)} (` : content.slice(cursor, span.startIndex)
    regions.push({startIndex: output.length, endIndex: output.length + text.length})
    output += text
    cursor = span.endIndex
  }
  return {output: output + content.slice(cursor), regions}
}

describe('rewriteWikilinksMulti', () => {
  it('several entries: each outermost candidate span replaced once, from the original, nothing else touched', () => {
    fc.assert(
      fc.property(multiCaseArb, ({content, map}) => {
        expect(rewriteWikilinksMulti(content, map)).toBe(spliced(content, map).output)
      }),
      fuzzParams(2000),
    )
  }, fuzzTestTimeout())

  it('every link disjoint from the replaced spans survives with its alias', () => {
    let pinned = 0
    fc.assert(
      fc.property(renameCaseArb, ({content, map}) => {
        const replaced = replacedSpans(content, map)
        const output = rewriteWikilinksMulti(content, map)
        const expected = spliced(content, map)
        const touches = (spans: ReadonlyArray<{startIndex: number; endIndex: number}>) =>
          (m: ParsedReference) => spans.some(r => m.startIndex < r.endIndex && r.startIndex < m.endIndex)
        const aliases = (refs: ParsedReference[]) => refs.map(m => m.alias).sort()
        const before = aliases(parseReferences(content).filter(m => !touches(replaced)(m)))
        if (output === expected.output) {
          expect(aliases(parseReferences(output).filter(m => !touches(expected.regions)(m)))).toEqual(before)
          return
        }
        // A misread name was pinned instead, which moves the text around it.
        pinned++
        const after = aliases(parseReferences(output))
        for (const alias of before) {
          expect(after).toContain(alias)
          after.splice(after.indexOf(alias), 1)
        }
      }),
      fuzzParams(2000),
    )
    if (isSmokeTier()) expect(pinned).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})
