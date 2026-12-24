// @vitest-environment node
/**
 * Fuzz suite for the span-replacement ladder (`preferredSpanReplacement`)
 * spliced the way its two callers splice it: `renameProcessor.ts` `applyPlan`
 * and `mergeRetargetProcessor.ts` `retargetReferenceContent` hand the result's
 * text to the wikilink rewriter with `skipEmbeds` / `pinnedTargetId` set iff it
 * is pinned.
 *
 * Both callers write the new text AND the stored reference entry in one
 * transaction, over every block linking the page, without looking at the
 * result. What they need true, and what says so here:
 *
 * 1. The splice replaces the link and nothing else. The expected text is built
 *    from the generator's own prefix and suffix, with the `[display](…)`
 *    wrapper found by a pattern over them.
 * 2. In ANY surrounding text the new span reads back as the entry the caller
 *    stores, and no other link or block ref changes. Read by the index's
 *    parsers from the finished text and compared with their reading of the
 *    text before; the ladder only ever parses its span alone.
 * 3. A link the reader could see is still one after the rewrite, naming the
 *    same page or block and, unless reported lossy, showing the requested
 *    label. Read from the real remark plugins, a grammar the ladder's own
 *    round trip never consults.
 * 4. A refusal (`null`) is legal but costs the link its target, so ordinary
 *    names must not be refused.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fc from 'fast-check'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { visit } from 'unist-util-visit'
import { parseExactReferenceBlockContent } from '@/data/referenceBlock'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { remarkBlockrefs } from '../markdown/blockrefs/remark-blockrefs'
import { remarkWikilinks } from '../markdown/wikilinks/remark-wikilinks'
import {
  MAX_ALIAS_LENGTH,
  parseBlockRefs,
  parseReferences,
  rewriteWikilinks,
  type SpanReplacement,
} from '../referenceParser'
import { preferredSpanReplacement } from '../spanReplacement'

const TARGET = 'cccccccc-1111-4111-8111-111111111111'
const OTHER = '11111111-1111-4111-8111-111111111111'

// The ladder reports each refusal and each lossy label.
beforeEach(() => { vi.spyOn(console, 'warn').mockImplementation(() => {}) })
afterEach(() => { vi.restoreAllMocks() })

/** A name around a recognizable core, so the old name, the new name and the
 *  context's own links never coincide. */
const nameArb = (core: string): fc.Arbitrary<string> => {
  const pieces = fc
    .array(fc.constantFrom('b', ' ', '.', '[x]', '[', ']', '[[', ']]', '(', ')', '((', '!', '\\', '\n'), {maxLength: 3})
    .map(parts => parts.join(''))
  return fc.tuple(pieces, pieces).map(([before, after]) => before + core + after)
}

/** The three requests the callers make. */
const requestArb = fc.oneof(
  // A rename that swaps one alias for another.
  fc.tuple(nameArb('old'), nameArb('new')).map(([old, next]) => ({old, wikilinkAlias: next as string | null, pinLabel: old})),
  // Any other release of an alias.
  nameArb('old').map(old => ({old, wikilinkAlias: null as string | null, pinLabel: old})),
  // A merge, which re-titles the link to the surviving alias.
  fc.tuple(nameArb('old'), nameArb('new')).map(([old, next]) => ({old, wikilinkAlias: next as string | null, pinLabel: next})),
)

const contextArb = fc
  .array(
    fc.constantFrom(
      '[[', ']]', '[', ']', '(', ')', '](', '!', ' ', 'z', '\n', '::',
      '[[z]]', '![[z]]', '[d]([[z]])', `((${OTHER}))`, `!((${OTHER}))`, `[l](((${OTHER})))`,
    ),
    {maxLength: 6},
  )
  .map(parts => parts.join(''))

/** What sits right against the link: nothing, an embed's `!`, or a wrapper. */
const frameArb = fc.oneof(
  {arbitrary: fc.constant(['', ''] as const), weight: 4},
  {
    arbitrary: fc.constantFrom(
      ['!', ''] as const, ['[d](', ')'] as const, ['[d e](', ')'] as const, ['[](', ')'] as const,
      ['![d](', ')'] as const, ['[d\n](', ')'] as const, ['(', ')'] as const, ['[see ', ']'] as const,
    ),
    weight: 4,
  },
)

interface Case {
  prefix: string
  suffix: string
  old: string
  wikilinkAlias: string | null
  pinLabel: string
}

const caseArb: fc.Arbitrary<Case> = fc
  .tuple(contextArb, frameArb, contextArb, requestArb)
  .map(([before, [open, close], after, request]) => ({prefix: before + open, suffix: close + after, ...request}))

const contentOf = ({prefix, suffix, old}: Case): string => `${prefix}[[${old}]]${suffix}`

/** Both callers enumerate links through the parser, so a case counts only when
 *  the parser reads the generated span as a link to `old`. */
const linksOld = (c: Case): boolean =>
  parseReferences(contentOf(c)).some(ref => ref.startIndex === c.prefix.length && ref.alias === c.old)

const ladder = (c: Case, targetId = TARGET): SpanReplacement | null =>
  preferredSpanReplacement({wikilinkAlias: c.wikilinkAlias, pinLabel: c.pinLabel, targetId, context: 'fuzz'})

const splice = (c: Case, replacement: SpanReplacement): string =>
  rewriteWikilinks(contentOf(c), c.old, replacement.text, {
    skipEmbeds: replacement.toTargetId !== null,
    pinnedTargetId: replacement.toTargetId ?? undefined,
    pinIfMisread: replacement.toTargetId === null ? {label: c.pinLabel, targetId: TARGET} : undefined,
  })

/** What a pinned label shows of a link display with brackets or a line break. */
const asLabel = (display: string): string => display.replace(/[[\]]/g, '').replace(/\n/g, ' ')

/** Where the markdown link around the generated span opens: the nearest `[`
 *  with only matched brackets, and no paragraph break, up to its `](`. */
const bracketedDisplayStart = (c: Case): number | null => {
  if (!c.prefix.endsWith('](') || !c.suffix.startsWith(')')) return null
  for (let at = c.prefix.length - 3; at >= 0; at--) {
    const display = c.prefix.slice(at + 1, -2)
    if (c.prefix[at] === '[' && unmatchedBrackets(display) === '') return display.includes('\n\n') ? null : at
  }
  return null
}

/** The range the splice must replace and what goes there, or null where a
 *  pinned form must leave the text alone: under a `!` it would be an image. */
const expectedSplice = (
  c: Case,
  replacement: SpanReplacement,
): {start: number; end: number; text: string} | null => {
  const start = c.prefix.length
  const end = start + c.old.length + 4
  if (replacement.toTargetId === null) return {start, end, text: replacement.text}
  const wrapper = /(!?)\[([^[\]\n]*)\]\($/.exec(c.prefix)
  if (wrapper !== null && c.suffix.startsWith(')')) {
    if (wrapper[1] === '!') return null
    return {start: wrapper.index, end: end + 1, text: `[${wrapper[2]}](((${replacement.toTargetId})))`}
  }
  const open = bracketedDisplayStart(c)
  if (open !== null) {
    const holdsReference = [...parseReferences(contentOf(c)), ...parseBlockRefs(contentOf(c))]
      .some(ref => ref.startIndex >= open && ref.endIndex <= start)
    if (c.prefix[open - 1] === '!' || holdsReference) return null
    return {start: open, end: end + 1, text: `[${asLabel(c.prefix.slice(open + 1, -2))}](((${replacement.toTargetId})))`}
  }
  if (c.prefix.endsWith('!')) return null
  return {start, end, text: replacement.text}
}

/** The brackets of `text` left once every matched pair is taken out. */
const unmatchedBrackets = (text: string): string => {
  let brackets = text.replace(/[^[\]]/g, '')
  while (brackets.includes('[]')) brackets = brackets.replaceAll('[]', '')
  return brackets
}

/** The parser settles which brackets belong to a link's name by counting, over
 *  the text around the link too. So the name, or one enclosing it, can be read
 *  differently when the splice changes which brackets are unmatched, or when an odd
 *  `]` follows the link and an unclosed `[[` precedes it. */
const bracketsReadTheSame = (c: Case, replacement: SpanReplacement): boolean => {
  const text = expectedSplice(c, replacement)?.text ?? c.old
  if (unmatchedBrackets(text) !== unmatchedBrackets(c.old)) return false
  const closersAfter = /^\]*/.exec(c.suffix)![0].length
  return replacement.toTargetId !== null || closersAfter % 2 === 0 || !/[[\]]/.test(replacement.refAlias)
}

/** The parser starts an aliased block ref's label at the first unclosed `[`, so
 *  one open before the link is read into a pinned label. */
const opensLabelBefore = (c: Case, replacement: SpanReplacement): boolean => {
  const at = expectedSplice(c, replacement)
  return at !== null && /\[[^\]\n]*$/.test(c.prefix.slice(0, at.start))
}

interface Span {
  startIndex: number
  endIndex: number
}

/** Everything the index reads from `content`, one string per reference. */
const readingOf = (content: string): string[] => [
  ...parseReferences(content).map(ref => JSON.stringify(['page', ref.alias, ref.startIndex, ref.endIndex])),
  ...parseBlockRefs(content).map(ref =>
    JSON.stringify(['block', ref.blockId, ref.embed, ref.startIndex, ref.endIndex])),
].sort()

const expectOnlyTheLinkChanged = (c: Case, replacement: SpanReplacement): void => {
  const content = contentOf(c)
  const at = expectedSplice(c, replacement)
  if (at === null) return
  const output = splice(c, replacement)
  const growth = at.text.length - (at.end - at.start)
  const moved = <T extends Span>(span: T): T => ({
    ...span,
    startIndex: span.startIndex >= at.end ? span.startIndex + growth : span.startIndex,
    endIndex: span.endIndex >= at.end ? span.endIndex + growth : span.endIndex,
  })
  const outside = (span: Span) => span.endIndex <= at.start || span.startIndex >= at.end
  const encloses = (span: Span) => span.startIndex < at.start && span.endIndex > at.end

  const expected = [
    ...parseReferences(content).filter(ref => outside(ref) || encloses(ref)).map(ref => {
      const span = moved(ref)
      // An enclosing link's name contains this one, so it changes with it.
      return {...span, alias: output.slice(span.startIndex + 2, span.endIndex - 2)}
    }).map(ref => JSON.stringify(['page', ref.alias, ref.startIndex, ref.endIndex])),
    ...parseBlockRefs(content).filter(outside).map(moved).map(ref =>
      JSON.stringify(['block', ref.blockId, ref.embed, ref.startIndex, ref.endIndex])),
    replacement.toTargetId === null
      ? JSON.stringify(['page', replacement.refAlias, at.start, at.start + at.text.length])
      : JSON.stringify(['block', replacement.refAlias, false, at.start, at.start + at.text.length]),
  ].sort()
  expect(readingOf(output)).toEqual(expected)
}

describe('span replacement, spliced', () => {
  it('replaces the link, or its whole display wrapper, and nothing else', () => {
    const reached = new Set<string>()
    fc.assert(
      fc.property(caseArb, c => {
        fc.pre(linksOld(c))
        const replacement = ladder(c)
        if (replacement === null) return
        // Where the new name would read as another, the splice pins instead.
        fc.pre(replacement.toTargetId !== null || bracketsReadTheSame(c, replacement))
        const content = contentOf(c)
        const at = expectedSplice(c, replacement)
        reached.add(at === null ? 'left alone' : replacement.toTargetId === null ? 'renamed'
          : at.end - at.start > c.old.length + 4 ? 'pinned over a wrapper' : 'pinned')
        expect(splice(c, replacement)).toBe(
          at === null ? content : content.slice(0, at.start) + at.text + content.slice(at.end),
        )
      }),
      fuzzParams(2000),
    )
    if (process.env.FUZZ_PATH) return
    expect([...reached].sort()).toEqual(['left alone', 'pinned', 'pinned over a wrapper', 'renamed'])
  }, fuzzTestTimeout())

  it('reads back as the stored entry in any surrounding text, leaving other references alone', () => {
    fc.assert(
      fc.property(caseArb, c => {
        fc.pre(linksOld(c))
        const replacement = ladder(c)
        if (replacement === null) return
        fc.pre(bracketsReadTheSame(c, replacement))
        fc.pre(replacement.toTargetId === null || !opensLabelBefore(c, replacement))
        expectOnlyTheLinkChanged(c, replacement)
      }),
      fuzzParams(3000),
    )
  }, fuzzTestTimeout())

  it('a renamed link names the page whatever brackets the name or the text around it has', () => {
    fc.assert(
      fc.property(caseArb, c => {
        fc.pre(linksOld(c))
        const replacement = ladder(c)
        if (replacement === null || replacement.toTargetId !== null) return
        const output = splice(c, replacement)
        if (output === contentOf(c)) return
        const names = [
          ...parseReferences(output).map(ref => ({at: ref.startIndex, names: ref.alias})),
          ...parseBlockRefs(output).map(ref => ({at: ref.startIndex, names: ref.blockId})),
        ].filter(ref => ref.at === c.prefix.length || ref.names === TARGET).map(ref => ref.names)
        // Pinned to the target would do as well as named.
        expect([[replacement.refAlias], [TARGET]]).toContainEqual(names)
      }),
      fuzzParams(1000),
    )
  }, fuzzTestTimeout())
})

// ──── Rendering ────

interface RenderedReference {
  kind: string
  names: string
  text: string
}

const textOf = (node: unknown): string => {
  const {value, children} = node as {value?: string; children?: unknown[]}
  return children === undefined ? value ?? '' : children.map(textOf).join('')
}

const processor = unified().use(remarkParse).use(remarkGfm).use(remarkWikilinks).use(remarkBlockrefs)

const renderedReferences = (content: string): RenderedReference[] => {
  const out: RenderedReference[] = []
  visit(processor.runSync(processor.parse(content), content), node => {
    if (!['wikilink', 'blockref'].includes(node.type)) return
    const {alias, blockId} = (node.data as {hProperties: {alias?: string; blockId: string}}).hProperties
    out.push({kind: node.type, names: alias ?? blockId, text: textOf(node)})
  })
  return out
}

/** Names built from text markdown leaves alone plus the two characters it does
 *  not, `\` and `[`, which the ladder has to answer for. */
const proseNameArb = (core: string): fc.Arbitrary<string> => {
  const pieces = fc
    .array(fc.constantFrom('b', 'c d', '.', ',', '[x]', '[', ']', '[[', ']]', '\\', '\\.'), {maxLength: 3})
    .map(parts => parts.join(''))
  return fc.tuple(pieces, pieces).map(([before, after]) => `${before}${core}${after}`)
}

const proseContextArb = fc
  .array(fc.constantFrom('z', ' ', '. ', '[', ']', '[[z]]', '![[z]]', '[d]([[z]])', `((${OTHER}))`), {maxLength: 5})
  .map(parts => parts.join(''))

const proseFrames = [['', ''], ['', ''], ['[d](', ')'], ['[d e](', ')'], ['(', ')'], ['[see ', ']']] as const

const proseCaseArb: fc.Arbitrary<Case> = fc
  .tuple(
    proseContextArb, fc.constantFrom(...proseFrames), proseContextArb,
    proseNameArb('old'), proseNameArb('new'), fc.constantFrom('swap', 'release', 'merge'),
  )
  .map(([before, [open, close], after, old, next, mode]) => ({
    prefix: before + open,
    suffix: close + after,
    old,
    wikilinkAlias: mode === 'release' ? null : next,
    pinLabel: mode === 'merge' ? next : old,
  }))

/** What shows is then the enclosing link, whose name this one is part of. */
const isInsideAnotherLink = (c: Case): boolean =>
  parseReferences(contentOf(c)).some(ref => ref.startIndex < c.prefix.length && ref.endIndex > c.prefix.length)

const expectStillRendered = (c: Case, replacement: SpanReplacement): void => {
  const before = renderedReferences(contentOf(c)).find(ref => ref.kind === 'wikilink' && ref.names === c.old)
  if (before === undefined || splice(c, replacement) === contentOf(c)) return
  const wrapped = before.text !== c.old
  const after = renderedReferences(splice(c, replacement))
  if (replacement.toTargetId === null) {
    const shown = after.filter(ref => ref.kind === 'wikilink' && ref.names === replacement.refAlias).map(ref => ref.text)
    // Markdown makes no link of a destination with a space in it, and the text
    // form it is then read as takes no bracketed display: the name shows.
    const texts = !wrapped ? [replacement.refAlias]
      : /[[\]]/.test(before.text) ? [before.text, replacement.refAlias] : [before.text]
    expect(shown.some(text => texts.includes(text)), `${JSON.stringify(shown)} shows one of ${JSON.stringify(texts)}`).toBe(true)
    return
  }
  const pinned = after.find(ref => ref.kind === 'blockref' && ref.names === TARGET)
  expect(pinned).toBeDefined()
  if (wrapped) expect(pinned!.text).toBe(asLabel(before.text))
  else if (!replacement.lossyLabel) expect(pinned!.text).toBe(c.pinLabel)
}

describe('span replacement, rendered', () => {
  it('keeps a visible link visible, on the same target, under the promised label', () => {
    fc.assert(
      fc.property(proseCaseArb, c => {
        fc.pre(linksOld(c))
        const replacement = ladder(c)
        if (replacement === null) return
        fc.pre(!isInsideAnotherLink(c))
        // An image's destination renders no reference; a name with a space in it
        // keeps markdown from reading one there, so a rename can make an image.
        const link = bracketedDisplayStart(c)
        fc.pre(link === null || c.prefix[link - 1] !== '!')
        fc.pre(replacement.toTargetId !== null
          || (bracketsReadTheSame(c, replacement) && unmatchedBrackets(replacement.text) === ''))
        expectStillRendered(c, replacement)
      }),
      fuzzParams(1000),
    )
  }, fuzzTestTimeout())
})

// ──── The ladder on its own ────

/** Ids a caller may hold: generated, upper-cased, and caller-chosen. */
const targetIdArb = fc.oneof(
  fc.uuid(),
  fc.uuid().map(id => id.toUpperCase()),
  fc.uuid().map(id => `${id}x`),
  fc.constantFrom('t', 'some id', 'a)b', ''),
)

describe('span replacement ladder', () => {
  it('drops label characters the grammar cannot hold rather than the target', () => {
    const label = fc.array(fc.constantFrom('a', ' ', ']', '\n', '\\', '(', ')', '!'), {maxLength: 8}).map(parts => parts.join(''))
    fc.assert(
      fc.property(label, pinLabel => {
        const pinned = preferredSpanReplacement({wikilinkAlias: null, pinLabel, targetId: TARGET, context: 'fuzz'})
        expect(pinned?.toTargetId).toBe(TARGET)
        if (/[\]\n]/.test(pinLabel)) expect(pinned?.lossyLabel).toBe(true)
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())

  it('writes a wikilink only for a name that reads back as itself', () => {
    const nameUpToTheCap = fc.oneof(
      {arbitrary: nameArb('new'), weight: 10},
      {arbitrary: fc.integer({min: MAX_ALIAS_LENGTH - 1, max: MAX_ALIAS_LENGTH + 2}).map(length => 'n'.repeat(length)), weight: 1},
      {arbitrary: fc.constantFrom('', ' ', ']'), weight: 1},
    )
    fc.assert(
      fc.property(nameUpToTheCap, name => {
        const replacement = preferredSpanReplacement({wikilinkAlias: name, pinLabel: 'old', targetId: TARGET, context: 'fuzz'})
        // The pin label is ordinary, so there is always a form to fall back to.
        expect(replacement).not.toBeNull()
        if (replacement!.toTargetId !== null) return
        expect(replacement!.refAlias).toBe(name)
        expect(parseReferences(replacement!.text))
          .toEqual([{alias: name, startIndex: 0, endIndex: replacement!.text.length}])
      }),
      fuzzParams(500),
    )
  }, fuzzTestTimeout())

  it('names the exact target id or refuses, as an inline span and as a marked row', () => {
    let refusedCase = 0
    fc.assert(
      fc.property(nameArb('old'), targetIdArb, fc.boolean(), (pinLabel, targetId, markedRow) => {
        const replacement = preferredSpanReplacement({
          wikilinkAlias: null, pinLabel, targetId, markedRow, context: 'fuzz',
        })
        if (replacement === null) {
          if (/^[0-9A-F-]{36}$/.test(targetId) && targetId !== targetId.toLowerCase()) refusedCase++
          return
        }
        expect(replacement.toTargetId).toBe(targetId)
        expect(replacement.refAlias).toBe(targetId)
        // Block ids are compared case-sensitively, so what a re-parse yields
        // must be the id itself.
        expect(parseBlockRefs(replacement.text).map(ref => ref.blockId)).toEqual([targetId])
        if (markedRow) {
          expect(replacement.lossyLabel).toBe(false)
          expect(parseExactReferenceBlockContent(`::${replacement.text}`))
            .toEqual({kind: 'blockRef', id: targetId, fieldForm: true})
        } else if (!replacement.lossyLabel) {
          expect(parseBlockRefs(replacement.text)[0].label).toBe(pinLabel)
        }
      }),
      fuzzParams(1500),
    )
    if (process.env.FUZZ_PATH) return
    expect(refusedCase).toBeGreaterThan(0)
  }, fuzzTestTimeout())

  it('never refuses an ordinary name, and prefers the living name to a pin', () => {
    const ordinary = fc.string({minLength: 1, maxLength: 20}).map(name => name.replace(/[[\]\\]/g, '.'))
    fc.assert(
      fc.property(ordinary, ordinary, fc.uuid(), fc.boolean(), (alias, pinLabel, targetId, markedRow) => {
        const request = {pinLabel, targetId, markedRow, context: 'fuzz'}
        expect(preferredSpanReplacement({...request, wikilinkAlias: alias}))
          .toEqual({text: `[[${alias}]]`, refAlias: alias, toTargetId: null, lossyLabel: false})
        const pinned = preferredSpanReplacement({...request, wikilinkAlias: null})
        expect(pinned?.text).toBe(markedRow ? `((${targetId}))` : `[${pinLabel}](((${targetId})))`)
        // Only surrounding whitespace is lost from an ordinary label.
        expect(pinned?.lossyLabel).toBe(!markedRow && pinLabel !== pinLabel.trim())
      }),
      fuzzParams(500),
    )
  }, fuzzTestTimeout())
})
