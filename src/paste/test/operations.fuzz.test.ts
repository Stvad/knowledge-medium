// @vitest-environment node
/**
 * Fuzz suite for the pure paste planners in `src/paste/operations.ts` — see
 * `src/test/fuzz.ts` for the smoke/deep tier mechanics.
 *
 * Targets and their contracts:
 *
 * - `planSingleBlockPaste`: normalizes CRLF/CR to LF
 *   and otherwise passes `{from, to}` straight through — no `Math.max`/`min`
 *   clamping anywhere in the function, unlike its sibling below. Its one
 *   production call site (`CodeMirrorContentRenderer.tsx`) passes
 *   `editorView.state.selection.main`, a live CodeMirror `SelectionRange`
 *   that CodeMirror itself guarantees satisfies `0 <= from <= to <=
 *   doc.length` — an out-of-range/unordered pair is not reachable in
 *   production. So the arbitrary below generates only in-contract selections
 *   (`0 <= from <= to <= docLength`); it does not probe clamping behavior
 *   the function was never meant to have.
 *
 * - `planEditModeMultilinePaste` is the converse: it
 *   DOES clamp (`Math.max(0, Math.min(...))`), so its selection
 *   arbitrary deliberately includes out-of-range and unordered `{from, to}`
 *   (negative, past `currentContent.length`, `from > to`). Oracles, each
 *   cited at its assertion below:
 *     - never throws, and returns `null` exactly when the parsed paste has
 *       no root to absorb (a blank/whitespace-only paste).
 *     - `parsed` is the parser's full output, unfiltered, returned verbatim
 *       — content sequence conservation, checked against a
 *       fresh `parseMarkdownToBlocks` call. (ids/orderKeys are `uuidv4`/
 *       jittered-key random per call — see markdownParser.fuzz.test.ts's
 *       note on `fractional-indexing-jittered` — so only `content` is
 *       compared, never `id`/`orderKey`.)
 *     - effective from/to are clamped into `[0, currentContent.length]`.
 *     - `targetContent` always starts with `currentContent.slice(0,
 *       clampedFrom)` (`prefix + mergedFirstContent` is always a
 *       leading segment of `targetContent`, in both branches).
 *     - `suffix`/`targetContent`'s trailing segment reconstruct
 *       `currentContent.slice(clampedTo)` exactly, branching on
 *       `createsAdditionalBlocks` — which is equivalent to
 *       `parsed.length > 1` (every id is unique, so "some block other than
 *       the absorbed root" reduces to "more than one block total").
 *     - `focusOffsetInTarget` is always
 *       `contentBeforeStructuralBreak.length`; derived exactly per branch
 *       below, which also implies the weaker `[0, targetContent.length]`
 *       range the task asked for.
 *     - fenced-code root: a multi-line absorbed root (an atomic token — the
 *       only parses that yield one block spanning newlines) is kept whole (`mergedFirstContent =
 *       absorbedRoot.content`), so `targetContent` contains the full fence
 *       body verbatim — checked directly with a fence-only generator.
 *
 *     - the first pasted line: a paste is built from lines whose marker, words
 *       and surrounding spaces the generator recorded, so what the first line
 *       adds at the caret is known without parsing anything. A bullet adds its
 *       text without the marker; any other line is added as written.
 *     - no word is lost or pasted twice: every word is unique, and the final
 *       blocks hold the block's own words and the pasted ones once each, in
 *       order.
 *
 * - `pasteChordIntent`: totality only — classifies an
 *   arbitrary key-event-shaped record into `'split' | 'single-block' |
 *   null` and never throws.
 */
import { describe, it, expect } from 'vitest'
import fc from 'fast-check'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import { lineFragmentArb } from '@/test/arbitraries/markdownSoup'
import { parseMarkdownToBlocks } from '@/utils/markdownParser'
import {
  pasteChordIntent,
  planEditModeMultilinePaste,
  planSingleBlockPaste,
  type EditModePasteSelection,
} from '../operations'

// ──── Shared pasted-text generator: line soup incl. bullets/headers/fences,
// mixed line endings, unicode, blank/empty. Fragment-level generators
// (indentArb/bulletMarkerArb/headerMarkerArb/fenceMarkerArb/wordArb/
// lineFragmentArb) live in `src/test/arbitraries/markdownSoup.ts`, shared
// with `markdownParser.fuzz.test.ts` — see that module's docblock for why
// sharing the corpus is a coverage feature, not just dedup. Mixed line
// endings (below) is this suite's own top-level composition. ────

const lineEndingArb = fc.constantFrom('\n', '\r\n', '\r')

/** Lines joined with independently-chosen line endings, so \n / \r\n / \r
 *  mixes land in one paste — exactly the normalization case
 *  `planSingleBlockPaste` documents handling. */
const lineSoupArb = fc.array(lineFragmentArb, {minLength: 1, maxLength: 12}).chain(lines =>
  fc.array(lineEndingArb, {minLength: lines.length - 1, maxLength: lines.length - 1}).map(seps => {
    let out = lines[0]
    for (let i = 1; i < lines.length; i++) out += seps[i - 1] + lines[i]
    return out
  }),
)

const pastedTextArb = fc.oneof(
  {arbitrary: fc.constant(''), weight: 1},
  {arbitrary: fc.constant('   \n\t\n  '), weight: 1}, // whitespace-only, no root to absorb
  {arbitrary: lineSoupArb, weight: 8},
)

// ──── planSingleBlockPaste ────

describe('planSingleBlockPaste', () => {
  // In-contract selections only — see docblock above for why out-of-range
  // inputs aren't meaningful here.
  const selectionArb = fc.integer({min: 0, max: 200}).chain(docLength =>
    fc.tuple(fc.integer({min: 0, max: docLength}), fc.integer({min: 0, max: docLength})).map(
      ([a, b]) => (a <= b ? {from: a, to: b} : {from: b, to: a}),
    ),
  )

  it('normalizes line endings, passes from/to through, cursor = from + insert.length, never throws', () => {
    fc.assert(
      fc.property(pastedTextArb, selectionArb, (pastedText, selection) => {
        const plan = planSingleBlockPaste(pastedText, selection)

        // `\r\n?` replaced with `\n`, so no bare \r or \r\n can survive
        // into `insert`.
        expect(plan.insert).not.toMatch(/\r/)

        // Pass-through, unchanged.
        expect(plan.from).toBe(selection.from)
        expect(plan.to).toBe(selection.to)

        // The caret lands after the insert.
        expect(plan.cursor).toBe(selection.from + plan.insert.length)
      }),
      fuzzParams(150),
    )
  })
})

// ──── planEditModeMultilinePaste ────

describe('planEditModeMultilinePaste', () => {
  const currentContentArb = fc.string({maxLength: 60})

  // Deliberately out-of-range / unordered: negative, past length, from > to,
  // and `to` sometimes omitted (optional per `EditModePasteSelection`).
  const rawFromToArb = fc.integer({min: -50, max: 250})
  const rawSelectionArb: fc.Arbitrary<EditModePasteSelection> = fc.record({
    from: rawFromToArb,
    to: fc.option(rawFromToArb, {nil: undefined}),
  })

  it(
    'never throws; clamps from/to; reconstructs prefix/suffix exactly; conserves `parsed` content',
    () => {
      fc.assert(
        fc.property(pastedTextArb, currentContentArb, rawSelectionArb, (pastedText, currentContent, selection) => {
          const plan = planEditModeMultilinePaste(pastedText, currentContent, selection)
          const freshParsed = parseMarkdownToBlocks(pastedText)

          if (freshParsed.length === 0) {
            // No root block to absorb.
            expect(plan).toBeNull()
            return
          }
          expect(plan).not.toBeNull()
          if (!plan) return

          // Conservation: `parsed` is the parser's full, unfiltered output.
          // ids/orderKeys are randomized per call
          // (uuidv4 / jittered keys), so compare content only.
          expect(plan.parsed.map(b => b.content)).toEqual(freshParsed.map(b => b.content))

          const clampedFrom = Math.max(0, Math.min(selection.from, currentContent.length))
          const clampedTo = Math.max(clampedFrom, Math.min(selection.to ?? selection.from, currentContent.length))
          expect(clampedFrom).toBeGreaterThanOrEqual(0)
          expect(clampedFrom).toBeLessThanOrEqual(currentContent.length)
          expect(clampedTo).toBeGreaterThanOrEqual(clampedFrom)
          expect(clampedTo).toBeLessThanOrEqual(currentContent.length)

          // targetContent always starts with the clamped prefix.
          const prefix = currentContent.slice(0, clampedFrom)
          expect(plan.targetContent.startsWith(prefix)).toBe(true)

          // `createsAdditionalBlocks` reduces to
          // `parsed.length > 1`: every parsed id is unique, so "some block
          // other than the absorbed root" is exactly "more than one block".
          const createsAdditionalBlocks = freshParsed.length > 1
          const trueSuffix = currentContent.slice(clampedTo)

          // Suffix reconstruction, branch-exact.
          if (createsAdditionalBlocks) {
            expect(plan.suffix).toBe(trueSuffix)
          } else {
            expect(plan.suffix).toBe('')
            expect(plan.targetContent.endsWith(trueSuffix)).toBe(true)
          }

          // focusOffsetInTarget = contentBeforeStructuralBreak.length always;
          // branch-exact value, which implies the
          // [0, targetContent.length] range.
          expect(plan.focusOffsetInTarget).toBeGreaterThanOrEqual(0)
          expect(plan.focusOffsetInTarget).toBeLessThanOrEqual(plan.targetContent.length)
          if (createsAdditionalBlocks) {
            expect(plan.focusOffsetInTarget).toBe(plan.targetContent.length)
          } else {
            expect(plan.focusOffsetInTarget).toBe(plan.targetContent.length - trueSuffix.length)
          }
        }),
        fuzzParams(150),
      )
    },
  )

  describe('the first pasted line', () => {
    interface Line {lead: string; marker: string; body: string; trail: string; eol: string}

    const BULLETS = ['- ', '* ', '+ ', '-', '- - ']
    /** Numbered words, so each is unique in its paste. The separators are ones
     *  JS or an editor may read as a line end but the parser does not. */
    const lineArb = fc.record({
      lead: fc.constantFrom('', '', '  ', '\t'),
      marker: fc.constantFrom('', '', ...BULLETS, '# ', '1. ', '- [ ] ', '> ', '|'),
      words: fc.integer({min: 0, max: 2}),
      separator: fc.constantFrom(' ', '\u2028', '\u2029', '\u0085'),
      trail: fc.constantFrom('', '', ' ', '\t'),
      eol: fc.constantFrom('\n', '\n', '\r\n', '\r'),
    })
    const pasteArb = fc.array(lineArb, {minLength: 1, maxLength: 4}).map(specs => {
      let count = 0
      return specs.map(({words, separator, marker, ...rest}): Line => ({
        ...rest,
        marker,
        // A bare `-` is a marker only with nothing after it.
        body: marker === '-' ? '' : Array.from({length: words}, () => `p${count++}q`).join(separator),
      }))
    })

    const written = ({lead, marker, body, trail}: Line) => `${lead}${marker}${body}${trail}`
    const isBullet = ({marker}: Line) => marker.startsWith('-') || marker === '* ' || marker === '+ '
    /** Lines the parser reads as one block with the lines after them. */
    const mayJoinNext = ({marker}: Line) => marker === '> ' || marker === '|'

    const reached = {emptyBullet: 0, separatorInBullet: 0, carriageReturn: 0, joinsNext: 0}

    it('adds what the parser read from it, and no pasted word is lost or repeated', () => {
      fc.assert(
        fc.property(pasteArb, fc.constantFrom('', 'left ', 'left'), fc.constantFrom('', ' right', 'right'), (lines, left, right) => {
          const plan = planEditModeMultilinePaste(
            lines.map(line => written(line) + line.eol).join(''), left + right, {from: left.length},
          )
          const pasted = lines.filter(line => written(line).trim() !== '')
          if (pasted.length === 0) {
            expect(plan).toBeNull()
            return
          }
          const {targetContent, absorbedRoot, parsed, suffix} = plan!
          const words = (text: string) => text.match(/p\d+q|left|right/g) ?? []
          const stored = [targetContent, ...parsed.filter(block => block !== absorbedRoot).map(block => block.content), suffix]
          expect(stored.flatMap(words)).toEqual(words([left, ...pasted.map(line => line.body), right].join(' ')))

          const [first] = pasted
          if (first.marker === '-' || (isBullet(first) && !first.body)) reached.emptyBullet++
          if (isBullet(first) && /[\u2028\u2029]/.test(first.body)) reached.separatorInBullet++
          if (first.eol === '\r' && pasted.length > 1) reached.carriageReturn++
          if (mayJoinNext(first)) {
            reached.joinsNext++
            return
          }
          const added = isBullet(first)
            ? `${first.marker.slice(2)}${first.body}`.trim()
            : written(first)
          expect(targetContent).toBe(left + added + (pasted.length === 1 ? right : ''))
        }),
        fuzzParams(400),
      )
      if (isSmokeTier()) for (const [shape, count] of Object.entries(reached)) expect(count, shape).toBeGreaterThan(5)
    }, fuzzTestTimeout())
  })

  describe('fenced-code absorbed root keeps the full body', () => {
    // Single fenced block, no prelude/postlude, so the parse yields exactly
    // one (multi-line) root — adapted from the fence generator in
    // markdownParser.fuzz.test.ts.
    const fenceCharArb = fc.constantFrom('`', '~')
    const fenceLenArb = fc.integer({min: 3, max: 5})
    const innerLineArb = fc.string({maxLength: 10}).map(s => s.replace(/[`~]/g, '.'))
    const fenceTextArb = fc
      .tuple(fenceCharArb, fenceLenArb, fc.array(innerLineArb, {maxLength: 6}))
      .map(([ch, len, innerLines]) => {
        const fence = ch.repeat(len)
        return [fence, ...innerLines, fence].join('\n')
      })

    it('targetContent contains the full fence body verbatim', () => {
      fc.assert(
        fc.property(fenceTextArb, currentContentArb, rawSelectionArb, (fenceText, currentContent, selection) => {
          const plan = planEditModeMultilinePaste(fenceText, currentContent, selection)
          const freshParsed = parseMarkdownToBlocks(fenceText)

          // Sanity on the generator: no prelude/postlude → single root.
          expect(freshParsed).toHaveLength(1)
          expect(freshParsed[0].content).toContain('\n')

          expect(plan).not.toBeNull()
          if (!plan) return
          expect(plan.targetContent).toContain(freshParsed[0].content)
        }),
        fuzzParams(80),
      )
    })
  })
})

// ──── pasteChordIntent ────

describe('pasteChordIntent: classifier totality', () => {
  const keyEventArb = fc.record({
    metaKey: fc.boolean(),
    ctrlKey: fc.boolean(),
    altKey: fc.boolean(),
    shiftKey: fc.boolean(),
    key: fc.oneof(fc.constantFrom('v', 'V', 'c', 'Enter', ' ', 'Meta'), fc.string({maxLength: 5})),
  })

  it("always returns 'split' | 'single-block' | null, never throws", () => {
    fc.assert(
      fc.property(keyEventArb, event => {
        const result = pasteChordIntent(event)
        expect(result === 'split' || result === 'single-block' || result === null).toBe(true)
      }),
      fuzzParams(100),
    )
  })
})
