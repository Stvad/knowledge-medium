// @vitest-environment node
/**
 * Fuzz suite for the agreement between what a block RENDERS as a reference and
 * what the reference index STORES for it.
 *
 * What a reader needs: a rendered link leads to the block the backlink names.
 * The index parses raw content (`referencesProcessor.ts` `buildSourcePlan`:
 * `parseReferences` + `parseBlockRefs`), the renderer parses what markdown
 * made of it, and `wikilinkMarkdownExtension` resolves a rendered alias
 * through the stored entries. So every rendered alias or block id must be one
 * the index holds; an alias it lacks renders as dead text, and a block id it
 * lacks is a visible reference with no backlink.
 *
 * Only that direction holds. A code span or an HTML comment stores an entry
 * and renders none, by design.
 *
 * The oracle is the index's own reading of the raw text. The renderer uses the
 * same scanner, but over markdown's text nodes, link destinations and rejoined
 * siblings, and that is where the two can part. The plugins run in the app's
 * order, taken from the plugin's own facet contribution.
 *
 * Outside the generator, because markdown decodes them inside an alias and the
 * index does not: backslash escapes, character references, and what it strips
 * at a line break (spaces, tabs, a blockquote's `>`). See
 * `faithfulWikilinkReplacement`.
 */
import { describe, expect, it } from 'vitest'
import fc from 'fast-check'
import { unified } from 'unified'
import remarkParse from 'remark-parse'
import remarkGfm from 'remark-gfm'
import { visit } from 'unist-util-visit'
import type { Block } from '@/data/block'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import { markdownExtensionsFacet } from '@/markdown/extensions'
import { fuzzParams, fuzzTestTimeout } from '@/test/fuzz'
import { referencesPlugin } from '../../../index'
import { parseBlockRefs, parseReferences } from '../../../referenceParser'

const A = '11111111-1111-4111-8111-111111111111'
const B = 'aaaaaaaa-2222-4222-8222-222222222222'

const markdownConfig = resolveFacetRuntimeSync(referencesPlugin).read(markdownExtensionsFacet)

interface Rendered {
  kind: 'wikilink' | 'pageembed' | 'blockref' | 'blockembed'
  alias?: string
  blockId: string
  hasCustomDisplay?: boolean
  aliased?: boolean
}

const targetOf = (alias: string): string => `target of ${alias}`

/** The reference nodes `content` renders, resolved through the entries the
 *  index would store for it. */
const renderReferences = (content: string): Rendered[] => {
  const config = markdownConfig({
    block: {id: 'host'} as Block, blockContext: {}, input: {},
    data: {
      content,
      references: parseReferences(content).map(({alias}) => ({alias, id: targetOf(alias)})),
      workspaceId: 'workspace',
    },
  })
  const processor = unified().use(remarkParse).use(remarkGfm).use(config.remarkPlugins)
  const rendered: Rendered[] = []
  visit(processor.runSync(processor.parse(content), content), node => {
    if (!['wikilink', 'pageembed', 'blockref', 'blockembed'].includes(node.type)) return
    const {hProperties} = node.data as {hProperties: Omit<Rendered, 'kind'>}
    rendered.push({kind: node.type as Rendered['kind'], ...hProperties})
  })
  return rendered
}

const looseTokenArb = fc.oneof(
  {arbitrary: fc.constantFrom('[[', ']]', '[', ']', '(', ')', '](', '((', '))', '!', ' ', 'a', 'word'), weight: 6},
  {arbitrary: fc.constantFrom('*', '**', '_', '~~', '`', '```', '#', '- ', '1. ', '|', '|-|', '"', ':', '^', '[^a]', '    '), weight: 2},
  {arbitrary: fc.constantFrom('<b>', '</b>', '<x y>', '<a href="', '">', '<!--', '-->', '<', '>'), weight: 2},
  {arbitrary: fc.constantFrom('http://e.co', 'www.e.co', 'q@e.co', '://'), weight: 2},
  {arbitrary: fc.constantFrom('\n', '\n\n'), weight: 1},
  {
    arbitrary: fc.constantFrom(
      '[[p]]', '![[p q]]', '[[Book of [x]]]', A, `((${A}))`, `!((${B}))`, `[l](((${B})))`,
      '*d*', '`c`', '<http://e.co>', '[http://e.co](http://e.co)', '![i](u)',
    ),
    weight: 4,
  },
)

const runOf = (maxLength: number): fc.Arbitrary<string> =>
  fc.array(looseTokenArb, {maxLength}).map(tokens => tokens.join(''))

/** Loose tokens, plus the two shapes the renderer has a pass for, holding
 *  whatever loose tokens make them hold: an alias markdown splits into several
 *  nodes, and a link whose destination is reference markup. */
const tokenArb = fc.oneof(
  {arbitrary: looseTokenArb, weight: 5},
  {arbitrary: runOf(3).map(inner => `[[${inner}]]`), weight: 1},
  {arbitrary: fc.tuple(runOf(2), runOf(3)).map(([display, url]) => `[${display}](${url})`), weight: 1},
  {arbitrary: fc.tuple(runOf(2), runOf(2)).map(([display, alias]) => `[${display}]([[${alias}]])`), weight: 1},
)

/** Under vitest's `development` export condition mdast-util-gfm-task-list-item
 *  asserts on a checkbox that starts the line after a bare list marker; the
 *  shipped build has no such assertion. */
const TASK_AFTER_BARE_MARKER = /([-*+]|\d+[.)])[ \t]*\n[ \t>]*\[[ \txX]\]/

const contentArb = fc
  .array(tokenArb, {maxLength: 10})
  .map(tokens => tokens.join('').replace(/[ \t]*(\n+)[ \t>]*/g, '$1'))
  .filter(content => !TASK_AFTER_BARE_MARKER.test(content))

/** The index stores nothing for a reference inside an aliased block ref's label,
 *  and it starts that label at the first unclosed `[`, ahead of where markdown
 *  does. */
const labelHidesReferences = (content: string): boolean =>
  parseBlockRefs(content).some(ref => ref.label !== undefined && /\[|\(\(/.test(ref.label))

/** Too few `]` to close every bracket: which nested link the last ones belong to
 *  depends on whether the reader sees the enclosing opener, and markdown can
 *  put that opener in another node (`[[<b>[[a [x]]]]`). */
const hasAliasMissingItsCloser = (content: string): boolean =>
  parseReferences(content).some(({alias}) => alias.split('[').length > alias.split(']').length)

/** The index reads `[[[a]]](url)` as a page named `[a]`; markdown reads a link
 *  whose text is `[[a]]`, taking a bracket the index gives to the name. */
const LINK_TAKES_A_WIKILINK_BRACKET = /\[\[\[[^]*\]\(|\]\]\]\(/

/** A destination the renderer declines to link is written back as text from
 *  mdast, which keeps a link title but not the delimiters it was typed with. */
const HAS_LINK_TITLE = /\]\(\S*\s+["'(]/

const expectIndexed = (content: string, rendered: readonly Rendered[]): void => {
  const aliases = new Set(parseReferences(content).map(ref => ref.alias))
  const blockIds = new Set(parseBlockRefs(content).map(ref => ref.blockId))
  for (const node of rendered) {
    if (node.alias === undefined) {
      expect(blockIds).toContain(node.blockId)
    } else {
      expect(aliases).toContain(node.alias)
      expect(node.blockId).toBe(targetOf(node.alias))
    }
  }
}

describe('rendered references are indexed references', () => {
  it('every rendered page or block reference resolves through a stored entry', () => {
    const reached = new Set<string>()
    fc.assert(
      fc.property(contentArb, content => {
        fc.pre(!labelHidesReferences(content)
          && !hasAliasMissingItsCloser(content)
          && !LINK_TAKES_A_WIKILINK_BRACKET.test(content)
          && !HAS_LINK_TITLE.test(content))
        const rendered = renderReferences(content)
        expectIndexed(content, rendered)
        for (const node of rendered) {
          reached.add(node.kind)
          if (node.hasCustomDisplay) reached.add('wikilink with display')
          if (node.aliased) reached.add('blockref with label')
          if (node.alias?.includes('<')) reached.add('alias rejoined across HTML')
          if (node.alias?.includes('@')) reached.add('alias rejoined across an autolink')
          if (node.alias?.includes('[[')) reached.add('nested alias')
        }
      }),
      fuzzParams(3000),
    )
    // A replay runs one case, so it reaches few of the shapes.
    if (process.env.FUZZ_PATH) return
    expect([...reached].sort()).toEqual([
      'alias rejoined across HTML', 'alias rejoined across an autolink', 'blockembed', 'blockref',
      'blockref with label', 'nested alias', 'pageembed', 'wikilink', 'wikilink with display',
    ])
  }, fuzzTestTimeout())

  it('a link keeps its display whatever formatting the display has', () => {
    const display = fc.array(fc.constantFrom('d', ' ', '*d*', '**d**', '`d`', '~~d~~', '<b>d</b>'), {minLength: 1, maxLength: 3})
      .map(parts => parts.join('').trim()).filter(text => text !== '')
    const name = fc.constantFrom('p', 'p q', 'p, q', 'a [x]')
    fc.assert(
      fc.property(display, name, (text, alias) => {
        const content = `[${text}]([[${alias}]])`
        expect(renderReferences(content))
          .toEqual([{kind: 'wikilink', alias, blockId: targetOf(alias), hasCustomDisplay: true}])
      }),
      fuzzParams(300),
    )
  }, fuzzTestTimeout())
})
