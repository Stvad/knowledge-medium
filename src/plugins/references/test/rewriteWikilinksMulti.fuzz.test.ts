// @vitest-environment node
/**
 * Fuzz suite for `rewriteWikilinksMulti` (referenceParser.ts), the one-pass
 * multi-alias rewriter the rename processor uses when one commit renames
 * several blocks at once (renameProcessor.ts `applyPlan`).
 *
 * What a consumer needs true, and the oracle for each:
 *
 * 1. With ONE entry it is exactly `rewriteWikilinks` — including the
 *    `skipEmbeds` and `pinnedTargetId` (wrapper-widening) options, since both
 *    rewriters share `spliceFor`. Differential against the single-alias
 *    rewriter, which `referenceParser.fuzz.test.ts` already pins.
 *
 * 2. With SEVERAL entries every ORIGINAL span is the target of at most one
 *    rewrite (its docblock: sequential passes would let `α → [[β]]` be
 *    consumed again by `β → [[γ]]`), nothing outside the replaced spans
 *    changes, and every candidate span not swallowed by an enclosing
 *    replaced span IS replaced. The oracle states that declaratively from
 *    `parseReferences(input)` alone: the candidates are marks whose alias is
 *    a key (minus `![[…]]` embeds for a `skipEmbeds` entry); the replaced
 *    set is the candidates no other candidate encloses; the expected output
 *    splices each one's literal text in. It shares neither the cursor-skip
 *    loop nor `spliceFor`. Replacement texts are chosen to bite: wikilinks
 *    to OTHER keys (the chaining hazard), `$&`-style strings (the
 *    `String.replace` pitfall), and the empty string. Pinned entries are
 *    left to property 1: their wrapper splice re-renders the author's
 *    display text, which only the single rewriter can say.
 *
 * 3. A rename never deletes or retargets an UNRELATED link: every input mark
 *    disjoint from all replaced spans parses back out of the output with the
 *    same alias. Read from `parseReferences(output)`. Restricted to DISJOINT
 *    marks on purpose — a mark ENCLOSING a replaced span legitimately changes
 *    alias (`[[o [[α]] t]]` → `[[o [[β]] t]]`, Roam's nested-title
 *    semantics) and one INSIDE a replaced span is legitimately consumed with
 *    it, so "every non-key alias is unchanged" is false by design. Drawn
 *    over span-shaped replacement texts only (see `spanTextFor`).
 *
 * Identity when no key occurs is a case of property 2 (the replaced set is
 * empty); the generators draw keys that are absent often enough to hit it.
 *
 * The loop's two `< cursor` skips are each redundant with the other (a
 * splice never starts after its mark), so property 2 pins the PAIR, not
 * either alone. The wrapper reach-back the second one names is unreachable:
 * every splice ends in `]` or `])`, and a wrapper display rejects `]`.
 *
 * String units: plain UTF-16 code units. The parser and the rewriters index
 * by code unit and treat nothing outside `[`, `]`, `(`, `)`, `!` specially,
 * so astral characters add no reachable branch here.
 */
import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import {
  parseReferences,
  renderWikilink,
  rewriteWikilinks,
  rewriteWikilinksMulti,
  type ParsedReference,
  type WikilinkRewrite,
} from '../referenceParser'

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

/** Replacement text for property 2: mostly a wikilink to another key (the
 *  chaining hazard), else a `$`-pattern, empty, or salad. */
const textFor = (keys: readonly string[]): fc.Arbitrary<string> =>
  fc.oneof(
    {arbitrary: fc.constantFrom(...keys).map(render), weight: 4},
    {arbitrary: fc.constantFrom('$&', "$'", '$`', '$1', ''), weight: 1},
    {arbitrary: saladArb, weight: 1},
  )

/** Span-shaped replacement texts, the only kind the rename processor splices
 *  (`SpanReplacement.text`). A bare `[` or an empty string would legitimately
 *  fuse with a neighbouring bracket into a different link, so property 3
 *  holds on this domain only. */
const spanTextFor = (keys: readonly string[]): fc.Arbitrary<string> =>
  fc.oneof(
    {arbitrary: fc.constantFrom(...keys, ...ALIASES).map(render), weight: 4},
    {arbitrary: fc.constantFrom('$&', 'plain', '$1 x'), weight: 1},
  )

const multiCaseArbWith = (texts: (keys: readonly string[]) => fc.Arbitrary<string>) =>
  contentArb.chain(content =>
    keysFor(content).chain(keys =>
      fc
        .tuple(...keys.map(() => fc.record({text: texts(keys), skipEmbeds: fc.boolean()})))
        .map(rewrites => ({
          content,
          map: new Map<string, WikilinkRewrite>(keys.map((k, i) => [k, rewrites[i]])),
        })),
    ),
  )

const multiCaseArb = multiCaseArbWith(textFor)
const spanCaseArb = multiCaseArbWith(spanTextFor)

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

describe('rewriteWikilinksMulti', () => {
  it('one entry agrees with rewriteWikilinks, options included', () => {
    fc.assert(
      fc.property(
        contentArb.chain(content =>
          fc.record({
            content: fc.constant(content),
            alias: keysFor(content).map(ks => ks[0]),
            text: fc.oneof(tokenArb, saladArb),
            skipEmbeds: fc.option(fc.boolean(), {nil: undefined}),
            pinnedTargetId: fc.option(fc.uuid(), {nil: undefined}),
          }),
        ),
        ({content, alias, text, skipEmbeds, pinnedTargetId}) => {
          const opts = {skipEmbeds, pinnedTargetId}
          expect(rewriteWikilinksMulti(content, new Map([[alias, {text, ...opts}]])))
            .toBe(rewriteWikilinks(content, alias, text, opts))
        },
      ),
      fuzzParams(2000),
    )
  }, fuzzTestTimeout())

  it('several entries: each outermost candidate span replaced once, from the original, nothing else touched', () => {
    fc.assert(
      fc.property(multiCaseArb, ({content, map}) => {
        let expected = ''
        let cursor = 0
        for (const span of replacedSpans(content, map)) {
          // Disjointness of the oracle's own set: a guard on the oracle, not
          // on the code under test.
          expect(span.startIndex).toBeGreaterThanOrEqual(cursor)
          expected += content.slice(cursor, span.startIndex) + map.get(span.alias)!.text
          cursor = span.endIndex
        }
        expected += content.slice(cursor)
        expect(rewriteWikilinksMulti(content, map)).toBe(expected)
      }),
      fuzzParams(2000),
    )
  }, fuzzTestTimeout())

  it('every link disjoint from the replaced spans survives with its alias', () => {
    fc.assert(
      fc.property(spanCaseArb, ({content, map}) => {
        const replaced = replacedSpans(content, map)
        const output = rewriteWikilinksMulti(content, map)
        // Where each replaced span's text landed in the output.
        const regions: Array<{start: number; end: number}> = []
        let shift = 0
        for (const span of replaced) {
          const text = map.get(span.alias)!.text
          const start = span.startIndex + shift
          regions.push({start, end: start + text.length})
          shift += text.length - (span.endIndex - span.startIndex)
        }
        const touchesInput = (m: ParsedReference) =>
          replaced.some(r => m.startIndex < r.endIndex && r.startIndex < m.endIndex)
        // A zero-width region (an empty replacement) still touches a mark
        // that straddles it.
        const touchesOutput = (m: ParsedReference) =>
          regions.some(r => m.startIndex < Math.max(r.end, r.start + 1) && r.start < m.endIndex
            && (r.start !== r.end || m.startIndex < r.start))
        const survivors = (refs: ParsedReference[]) => refs.map(m => m.alias).sort()
        const before = survivors(parseReferences(content).filter(m => !touchesInput(m)))
        const after = survivors(parseReferences(output).filter(m => !touchesOutput(m)))
        expect(after).toEqual(before)
      }),
      fuzzParams(2000),
    )
  }, fuzzTestTimeout())
})
