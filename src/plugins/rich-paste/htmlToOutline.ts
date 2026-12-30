import { fromDom } from 'hast-util-from-dom'
import { defaultHandlers, toMdast, type Handle } from 'hast-util-to-mdast'
import type {
  Delete, Emphasis, InlineCode, Link, List, Nodes, Paragraph, Parents, PhrasingContent, Root, RootContent, Strong, Text,
} from 'mdast'
import { gfmToMarkdown } from 'mdast-util-gfm'
import { toMarkdown, type Options as ToMarkdownOptions } from 'mdast-util-to-markdown'
import { parseBlockRefs, parseOutermostReferences } from '@/plugins/references/referenceParser.js'
import { outlineFromTokens, type OutlineNode, type OutlineToken } from '@/utils/markdownParser.js'
import { FLOW_ELEMENTS, normalizeClipboardDom } from './normalizeClipboardDom.js'

export type ClipboardHtmlConversion =
  /** The plain text is the better source (an outliner's own copy), or the
   *  HTML carries nothing it lacks — paste the text as usual. Never chosen
   *  when there is no plain text to paste. */
  | {kind: 'plain'}
  /** A single line ready to insert at the caret, with any inline markdown. */
  | {kind: 'inline'; markdown: string}
  | {kind: 'outline'; blocks: OutlineNode[]}

/** Convert clipboard `text/html` into an outline: one block per heading,
 *  paragraph, list item, table, code block or quote, nested by the shared
 *  paste structuring rules (`outlineFromTokens`), each block's content written
 *  as markdown. `plainText` is the same clipboard's `text/plain`. At an
 *  inline insertion point, a standalone heading becomes a text insert. */
export const convertClipboardHtml = (
  html: string,
  plainText: string,
  placement: 'block' | 'inline' = 'block',
): ClipboardHtmlConversion => {
  const body = new DOMParser().parseFromString(html, 'text/html').body
  if (hasOutlinerReferences(plainText, body)) return {kind: 'plain'}
  normalizeClipboardDom(body)
  const mdast = fitRows(separateBlocks(toMdast(fromDom(body), {handlers: FLOW_HANDLERS}) as Root)) as Root
  sanitize(mdast)
  splitAtBlankLines(mdast)
  // With no plain text (an html-only clipboard) the html is the only source.
  if (plainText.trim() && !(carriesStructure(mdast, isCodeView(body)) && keepsAllText(body, mdast))) return {kind: 'plain'}

  const tokens: OutlineToken[] = []
  walkFlow(mdast.children, 0, tokens)
  if (tokens.length === 0) return {kind: 'plain'}
  const [only] = tokens
  if (placement === 'inline' && tokens.length === 1 && only.kind === 'heading') {
    // Clipboard line breaks around a heading delimit it as a block. Breaks
    // within its text become spaces so the heading can fit into a sentence.
    const text = plainText.replace(/^[\r\n]+|[\r\n]+$/g, '').replace(/\r\n?|\n/g, ' ')
    if (!text.trim()) return {kind: 'inline', markdown: only.content.slice(only.level + 1)}
    const literal = markdown({type: 'text', value: text.replace(/^[ \t]+|[ \t]+$/g, '')})
    return {kind: 'inline', markdown: restoreInlineEdgeSpaces(literal, text)}
  }
  if (tokens.length === 1 && only.kind === 'paragraph' && !only.content.includes('\n')) {
    // The plain text's lines are ones the html failed to mark (CSS-drawn
    // breaks); a one-line insert would run them together.
    if (plainText.trim().includes('\n')) return {kind: 'plain'}
    return {kind: 'inline', markdown: restoreInlineEdgeSpaces(only.content, plainText)}
  }
  return {kind: 'outline', blocks: outlineFromTokens(tokens)}
}

/** Keep the selection's edge spaces, such as a double-clicked word's
 *  trailing space, so a caret paste doesn't glue words together. */
const restoreInlineEdgeSpaces = (markdown: string, plainText: string): string => {
  const lead = /^[ \t]*/.exec(plainText)?.[0] ?? ''
  const trail = /[ \t]*$/.exec(plainText)?.[0] ?? ''
  return `${lead}${markdown}${trail}`
}

/** Roam's 9-character block uids, which this app's own grammar (UUIDs) doesn't read. */
const ROAM_BLOCK_REFERENCE = /\(\([\w-]{9}\)\)/g

/** The reference spans in `text`: this app's grammar — balanced `[[page]]`
 *  aliases and `((uuid))` refs, as the references plugin parses them — plus
 *  Roam's uid refs. */
const outlinerReferences = (text: string): string[] => [
  ...[...parseOutermostReferences(text), ...parseBlockRefs(text)]
    .map(reference => text.slice(reference.startIndex, reference.endIndex)),
  ...(text.match(ROAM_BLOCK_REFERENCE) ?? []),
]

/** Outliner copies (Roam, Logseq) put their `[[page]]` / `((block))`
 *  references in the plain text; HTML beside it is a rendering that has lost
 *  them, so the text is the better source. The same characters inside code
 *  (`if ((ready))`, `m[[i]]`) are just code. */
const hasOutlinerReferences = (plainText: string, body: HTMLElement): boolean => {
  const code = [...body.querySelectorAll('pre, code')]
    .filter(element => element.tagName === 'PRE' || !element.closest('pre')) // a <pre>'s <code> once
    .map(element => element.textContent ?? '')
    .join('\n')
  const inCode = counts(outlinerReferences(code))
  return [...counts(outlinerReferences(plainText))].some(([reference, count]) => count > (inCode.get(reference) ?? 0))
}

const counts = (items: readonly string[]): Map<string, number> => {
  const result = new Map<string, number>()
  for (const item of items) result.set(item, (result.get(item) ?? 0) + 1)
  return result
}

/** A copy from a code *view* — an IDE, a raw file, a terminal — rather than
 *  a code block on a page: a `<pre>` with no `<code>` (web and chat code
 *  blocks mark theirs). */
const isCodeView = (body: HTMLElement): boolean => !body.querySelector('code')

/** Whether the HTML says anything the plain text doesn't. Plain paragraphs
 *  are what the text path already produces, and a code view's plain text is
 *  the better source (it may be a markdown file to parse as an outline).
 *  Neither is worth taking over the paste for. A line break is worth it: the
 *  plain text can't tell it from a paragraph break. */
const carriesStructure = (root: Root, codeView: boolean): boolean => {
  if (codeView && root.children.length === 1 && root.children[0].type === 'code') return false
  const hasMarkup = (node: Nodes): boolean =>
    !['root', 'paragraph', 'text'].includes(node.type) ||
    ('children' in node && node.children.some(hasMarkup))
  return hasMarkup(root)
}

/** Whether the conversion kept every letter and digit of the HTML's text,
 *  in order. The converter ignores some elements outright (`<math>`,
 *  `<menu>`…); silently losing their text is worse than pasting plain. */
const keepsAllText = (body: HTMLElement, root: Root): boolean =>
  alphanumerics(literalText(root)) === alphanumerics(body.textContent ?? '')

const alphanumerics = (text: string): string => text.replace(/[^\p{L}\p{N}]/gu, '')

const literalText = (node: Nodes): string =>
  'value' in node ? node.value : 'children' in node ? node.children.map(literalText).join('') : ''

const walkFlow = (nodes: readonly RootContent[], indent: number, tokens: OutlineToken[]): void => {
  for (const node of nodes) {
    switch (node.type) {
      case 'heading': {
        // A `#` run after a space at the end would read back as the heading's closing marker.
        const inline = phrasing(node.children).replace(/([ \t])(#+)$/, '$1\\$2')
        if (inline) tokens.push({kind: 'heading', level: node.depth, indent, content: `${'#'.repeat(node.depth)} ${inline}`})
        break
      }
      case 'paragraph': {
        const content = phrasing(node.children)
        if (content) tokens.push({kind: 'paragraph', indent, content})
        break
      }
      case 'list':
        node.children.forEach((item, index) => {
          const [first, ...rest] = item.children
          const inline = first?.type === 'paragraph' ? phrasing(first.children) : ''
          if (inline) {
            // Ordered items keep their number and task items their checkbox,
            // matching a markdown-text paste of `1. [x] item`.
            // `<ol reversed>` / `<li value>` are not honoured: rare in copied content.
            const number = node.ordered ? `${(node.start ?? 1) + index}. ` : ''
            const checkbox = item.checked == null ? '' : item.checked ? '[x] ' : '[ ] '
            tokens.push({kind: 'list-item', indent, content: `${number}${checkbox}${inline}`})
          }
          // An item with no text of its own (e.g. only a sub-list) nests its
          // content under whatever precedes it.
          walkFlow(inline ? rest : item.children, indent + 1, tokens)
        })
        break
      case 'code':
      case 'blockquote':
      case 'table':
        if (hasContent(node)) tokens.push({kind: 'atomic', indent, content: markdown(node)})
        break
      // Thematic breaks, definitions, raw html: no block worth making.
    }
  }
}

const MARKDOWN_OPTIONS: ToMarkdownOptions = {
  extensions: [gfmToMarkdown()],
  bullet: '-',
  // Blocks render with `white-space: break-spaces`, so a plain newline is a line
  // break — the same thing Shift+Enter types — where markdown's `\` hard
  // break would show its backslash in the editor.
  handlers: {break: () => '\n'},
}

const markdown = (node: Nodes): string =>
  toMarkdown(node, MARKDOWN_OPTIONS).replace(/\n+$/, '')

/** Inline markdown for phrasing content, escaped so a block that merely
 *  starts with `#`, `-` or `1.` isn't read back as a heading or list; empty
 *  when there is no text or image (whitespace alone, such as a heading's
 *  lone line break, would otherwise serialize as `&#x20;`). */
const phrasing = (children: PhrasingContent[]): string =>
  children.some(hasContent) ? markdown({type: 'paragraph', children}).trim() : ''

/** Whether `node` holds any text or image — an empty table or quote would
 *  otherwise paste as a block of bare pipes or `>`. */
const hasContent = (node: Nodes): boolean => {
  if (node.type === 'image') return true
  if ('value' in node && node.value.trim() !== '') return true
  return 'children' in node && node.children.some(hasContent)
}

/** `node` with what its headings and tables can't spell replaced: a heading
 *  and a GFM table row are each one line, so a line break is a space there;
 *  and a table reads `\|` as a pipe even in code, so code holding one is
 *  plain text. */
const fitRows = (node: Nodes, row?: 'heading' | 'table'): Nodes => {
  const within = node.type === 'heading' || node.type === 'table' ? node.type : row
  if (within && node.type === 'break') return {type: 'text', value: ' '}
  if (within && 'value' in node) {
    const value = node.value.replace(/\n/g, ' ')
    const pipeInCode = within === 'table' && node.type === 'inlineCode' && value.includes('\\|')
    return pipeInCode ? {type: 'text', value} : {...node, value}
  }
  if (!('children' in node)) return node
  return {...node, children: node.children.map(child => fitRows(child, within))} as Nodes
}

/** What an empty block leaves: a paragraph that holds nothing, only keeping
 *  apart what is around it. */
const boundary = (): Paragraph => ({type: 'paragraph', children: []})

/** Whether `node` is a block with nothing in it, only keeping apart what is
 *  around it. An empty list item counts in its list's numbers, and a rule shows. */
const isBoundary = (node: Nodes): boolean =>
  ['blockquote', 'code', 'heading', 'list', 'paragraph', 'table'].includes(node.type) && !hasContent(node)

/** Conversion of the {@link FLOW_ELEMENTS}. The converter drops an empty one,
 *  which would join the texts on either side; here it leaves a boundary. */
const FLOW_HANDLERS: Record<string, Handle> = Object.fromEntries(FLOW_ELEMENTS.map((tag): [string, Handle] => {
  // The converter reads a <details> as inline.
  const convert = defaultHandlers[tag === 'details' ? 'div' : tag] as Handle
  return [tag, (state, element, parent) => {
    const converted = convert(state, element, parent)
    const isEmpty = Array.isArray(converted) ? converted.length === 0 : !converted
    return isEmpty ? boundary() : converted
  }]
}))

/** The block types the converter emits. A `tableRow` is one here because,
 *  splitting a link around a table, the converter puts the link inside it. */
const BLOCKS: ReadonlySet<Nodes['type']> = new Set([
  'blockquote', 'code', 'heading', 'list', 'listItem', 'paragraph', 'table', 'tableRow', 'thematicBreak',
])

/** Markdown keeps phrasing and blocks apart; the converter mixes them where
 *  the HTML does. It reads a `<summary>` as a paragraph, leaves blocks inside
 *  `<b>` or `<i>`, and, splitting a link around the blocks in it, puts the
 *  link inside a list; serialized there, a block's text runs into its
 *  neighbours or is dropped. And it puts a list's content outside its items
 *  in an item of its own, bare, where no block reads it. So each block is
 *  lifted out beside the phrasing around it, dropping the inline markup that
 *  wrapped it, and bare phrasing in a list item becomes a paragraph. A
 *  boundary goes once what it kept apart is. */
const separateBlocks = (root: Root): Root => separate(root)[0] as Root

/** `node` as a sequence of nodes in which phrasing and blocks don't mix. */
const separate = (node: Nodes): Nodes[] => {
  if (!('children' in node)) return [node]
  const children = (node.children as Nodes[]).flatMap(separate)
  if (children.length === 0 && (node.type === 'paragraph' || node.type === 'heading')) return [boundary()]
  if (node.type === 'paragraph' || node.type === 'heading' || isInlineMarkup(node)) {
    return aroundBlocks(children, run => [{...node, children: run} as Nodes])
  }
  // A run with no text (a `<br>` between items) is no paragraph.
  const paragraph = (run: Nodes[]): Nodes[] =>
    run.some(hasContent) ? [{type: 'paragraph', children: run as PhrasingContent[]}] : []
  const separated = node.type === 'listItem' ? aroundBlocks(children, paragraph) : children
  const kept = separated.filter(child => !isBoundary(child))
  if (node.type === 'list') return [{...node, children: kept} as Nodes]
  const blocks = itemsInLists(kept)
  if (node.type !== 'listItem') return [{...node, children: blocks} as Nodes]
  // Written with no blank line between them, anything but a list would
  // continue the text above it.
  const spread = node.spread || blocks.slice(1).some(block => block.type !== 'list')
  return [{...node, spread, children: blocks} as Nodes]
}

/** `nodes` with each run of list items put in a list: an `<li>` can stand
 *  outside one, or in a link inside its list, and has no spelling there. */
const itemsInLists = (nodes: readonly Nodes[]): Nodes[] => {
  const result: Nodes[] = []
  let list: List | undefined
  for (const node of nodes) {
    if (node.type !== 'listItem') {
      list = undefined
      result.push(node)
    } else if (list) list.children.push(node)
    else result.push(list = {type: 'list', spread: false, children: [node]})
  }
  return result
}

/** `nodes` with each run of phrasing between their blocks replaced by `wrap(run)`. */
const aroundBlocks = (nodes: readonly Nodes[], wrap: (run: Nodes[]) => Nodes[]): Nodes[] => {
  const result: Nodes[] = []
  let run: Nodes[] = []
  for (const node of nodes) {
    if (!BLOCKS.has(node.type)) {
      run.push(node)
      continue
    }
    if (run.length > 0) result.push(...wrap(run))
    result.push(node)
    run = []
  }
  if (run.length > 0) result.push(...wrap(run))
  return result
}

/** Split paragraphs where two or more line breaks meet: `<br><br>` is how
 *  plain-text-era pages separate paragraphs, so only a single `<br>` stays a
 *  line break inside its block. In place, after {@link sanitize}, which lifts
 *  such a run out of inline markup. */
const splitAtBlankLines = (node: Parents): void => {
  node.children = node.children.flatMap((child): Nodes[] => {
    // A piece left empty (a leading or trailing run) becomes an empty
    // paragraph, which `walkFlow` skips like any other.
    if (child.type === 'paragraph') {
      return betweenBlankLines(child.children).map(piece => ({...child, children: cutEdges(piece, isBreak)[1]}))
    }
    if ('children' in child) splitAtBlankLines(child)
    return [child]
  }) as typeof node.children
}

const isBreak = (node: PhrasingContent): boolean => node.type === 'break'

const isBlankText = (node: PhrasingContent): boolean =>
  node.type === 'text' && node.value.trim() === ''

/** `children` as those `isEdge` holds for at the start, the rest, and those
 *  at the end. */
const cutEdges = (
  children: readonly PhrasingContent[],
  isEdge: (node: PhrasingContent) => boolean,
): [PhrasingContent[], PhrasingContent[], PhrasingContent[]] => {
  const first = children.findIndex(node => !isEdge(node))
  if (first === -1) return [[...children], [], []]
  const end = children.findLastIndex(node => !isEdge(node)) + 1
  return [children.slice(0, first), children.slice(first, end), children.slice(end)]
}

/** `children` cut at each run of two or more line breaks. */
const betweenBlankLines = (children: readonly PhrasingContent[]): PhrasingContent[][] => {
  const pieces: PhrasingContent[][] = [[]]
  for (let i = 0; i < children.length; i++) {
    if (isBreak(children[i])) {
      // The run of breaks (and the whitespace between them) starting here.
      let end = i + 1
      let breaks = 1
      while (end < children.length && (isBreak(children[end]) || isBlankText(children[end]))) {
        if (isBreak(children[end])) breaks++
        end++
      }
      if (breaks >= 2) {
        pieces.push([])
        i = end - 1
        continue
      }
    }
    pieces[pieces.length - 1].push(children[i])
  }
  return pieces
}

/** Drop what can't work once pasted (fragment and relative links, `data:`/
 *  `blob:` images) and link titles, and tidy inline markup, code spans and
 *  the text left touching, in place. `markupAround` is the inline markup
 *  `node` sits in. */
const sanitize = (node: Parents, markupAround: ReadonlySet<Nodes['type']> = new Set()): void => {
  const around = isInlineMarkup(node) ? new Set([...markupAround, node.type]) : markupAround
  const children = spellable(around.has('link'), node.children.flatMap((child): Nodes[] => {
    if (child.type === 'link') {
      const href = absoluteHref(child.url)
      if (href === undefined) {
        sanitize(child, around)
        return child.children
      }
      child.url = href
      child.title = null // a hover tooltip on the source page; clutter in a block
    }
    if (child.type === 'image') {
      if (absoluteHref(child.url, IMAGE_PROTOCOLS) === undefined) return []
      child.title = null
    }
    if ('children' in child) sanitize(child, around)
    if (!isInlineMarkup(child)) return [child]
    // Markup inside the same markup adds nothing, and nested strikes (`~~~~`)
    // would open a code fence.
    return around.has(child.type) ? child.children : withinLines(child)
  }))
  node.children = withoutLineEdgeSpaces(children, !isInlineMarkup(node)) as typeof node.children
}

/** `nodes` without the spaces beside a line break, or at either end when
 *  those are a line's ends. They don't show, and the serializer would write
 *  them as `&#x20;`. */
const withoutLineEdgeSpaces = (nodes: readonly Nodes[], endsAreLineEnds: boolean): Nodes[] => {
  const isLineEnd = (node: Nodes | undefined): boolean => node ? node.type === 'break' : endsAreLineEnds
  return nodes.flatMap((node, i): Nodes[] => {
    if (node.type !== 'text') return [node]
    let {value} = node
    if (isLineEnd(nodes[i - 1])) value = value.replace(/^[ \t]+/, '')
    if (isLineEnd(nodes[i + 1])) value = value.replace(/[ \t]+$/, '')
    return value ? [{...node, value}] : []
  })
}

/** `nodes` as markdown can spell them: touching text joined, touching code
 *  spans and marks of one kind too, and empty code spans dropped. The serializer escapes each text
 *  on its own, so syntax that forms only across two goes unescaped (`1` and
 *  `. Install` read back as a list item); an empty code span writes as two
 *  literal backticks (two in a row open a code fence); and `` `a``b` `` reads
 *  back as one span holding the backticks, as `~~a~~~~b~~` shows its tildes. In a link, code that would end a
 *  definition's label becomes a text of its own — checked once spans are
 *  joined, as `]:` can form across two. */
const spellable = (inLink: boolean, nodes: Nodes[]): Nodes[] => {
  const joined = joinTouching(inLink, nodes)
  if (!inLink) return joined
  return joined.map((node): Nodes => endsDefinitionLabel(node) ? {type: 'text', value: node.value} : node)
}

/** Read back, a link's text ends at its first `]` when it could be a
 *  definition's label (`` [`a]: b`](…) `` defines `` `a ``), and code can't
 *  escape one. */
const endsDefinitionLabel = (node: Nodes): node is InlineCode =>
  node.type === 'inlineCode' && node.value.includes(']:')

const joinTouching = (inLink: boolean, nodes: readonly Nodes[]): Nodes[] => {
  const kept: Nodes[] = []
  for (const node of nodes) {
    if (node.type === 'inlineCode' && node.value === '') continue
    const previous = kept.at(-1)
    if (previous?.type !== node.type) kept.push(node)
    else if (joinable(node) && joinable(previous)) previous.value += node.value
    else if (isMark(node) && isMark(previous)) {
      previous.children = spellable(inLink, [...previous.children, ...node.children]) as PhrasingContent[]
    } else kept.push(node)
  }
  return kept
}

const joinable = (node: Nodes): node is InlineCode | Text => node.type === 'inlineCode' || node.type === 'text'

const isMark = (node: Nodes): node is Delete | Emphasis | Strong => isInlineMarkup(node) && node.type !== 'link'

type InlineMarkup = Delete | Emphasis | Link | Strong

const isInlineMarkup = (node: Nodes): node is InlineMarkup =>
  node.type === 'delete' || node.type === 'emphasis' || node.type === 'link' || node.type === 'strong'

/** `markup` so that none of it spans a blank line, which markdown markup
 *  can't: one copy for each piece between them, with the line breaks and
 *  whitespace at its edges outside it. */
const withinLines = (markup: InlineMarkup): PhrasingContent[] =>
  betweenBlankLines(markup.children).flatMap((children, i): PhrasingContent[] => [
    ...(i > 0 ? [{type: 'break'}, {type: 'break'}] as const : []),
    ...withEdgesOutside({...markup, children}),
  ])

/** `markup` with the line breaks and whitespace at its edges moved outside
 *  it — markdown can't close emphasis after a space, so the serializer would
 *  write the space as `&#x20;` — or unwrapped when nothing is left inside it
 *  (an icon's empty `<i>`, an anchor link whose only content was an icon). */
const withEdgesOutside = (markup: InlineMarkup): PhrasingContent[] => {
  const [before, children, after] = cutEdges(markup.children, node => isBreak(node) || isBlankText(node))
  const lead = takeEdgeWhitespace(children[0], /^\s+/)
  const trail = takeEdgeWhitespace(children.at(-1), /\s+$/)
  return [
    ...before, ...lead,
    ...(children.some(hasContent) ? [{...markup, children}] : children),
    ...trail, ...after,
  ]
}

/** Remove the whitespace `edge` matches from `node` if it is text, returning
 *  it as a text node of its own. */
const takeEdgeWhitespace = (node: PhrasingContent | undefined, edge: RegExp): Text[] => {
  if (node?.type !== 'text') return []
  const whitespace = edge.exec(node.value)?.[0]
  if (!whitespace) return []
  node.value = node.value.replace(edge, '')
  return [{type: 'text', value: whitespace}]
}

const LINK_PROTOCOLS = ['http:', 'https:', 'mailto:']
const IMAGE_PROTOCOLS = ['http:', 'https:']

/** `url` if it is absolute with an allowed protocol — unwrapping Google's
 *  `google.com/url?q=` redirect — else undefined. */
const absoluteHref = (url: string, protocols = LINK_PROTOCOLS): string | undefined => {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return undefined // relative or a bare #fragment: nothing to point at here
  }
  if (/^(www\.)?google\.com$/.test(parsed.hostname) && parsed.pathname === '/url') {
    const target = parsed.searchParams.get('q')
    return target ? absoluteHref(target, protocols) : undefined
  }
  return protocols.includes(parsed.protocol) ? url : undefined
}
