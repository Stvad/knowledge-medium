import { Plugin } from 'unified'
import { visit, SKIP } from 'unist-util-visit'
import { Link, Literal, Parent, RootContent } from 'mdast'
import {
  MAX_ALIAS_LENGTH,
  isPageEmbed,
  linkFormWrapperAround,
  parseOutermostReferences,
} from '../../referenceParser.ts'

/** Every pass finds its spans through `parseOutermostReferences`, so they all
 *  inherit `MAX_ALIAS_LENGTH` from it; pass 2 re-checks anyway, as defence in
 *  depth. A pass with a matcher of its own renders a live-looking link for a
 *  span the reference index reads differently or not at all. */
const withinAliasCap = (alias: string) => alias.length <= MAX_ALIAS_LENGTH

/** Degrade a rejected `[display]([[alias]])` link to literal markup while
 *  keeping its display content intact.
 *
 *  The display is REUSED as parsed nodes rather than flattened to a
 *  string. Flattening looked simpler but silently dropped any leaf that
 *  carries neither `value` nor `children` — an `image` is exactly that
 *  shape, so `[![alt](pic.png)]([[…]])` degraded to `[]([[…]])`, losing
 *  the picture and its alt text. Splicing the original
 *  children back in cannot lose content, and it preserves emphasis and
 *  inline code as rendered marks instead of as stringified source.
 *
 *  What degrades is the LINK, not the display: children stay rendered
 *  nodes rather than being flattened back to source text. That is the
 *  deliberate choice, and it sets the limit of this reconstruction — the
 *  destination is rebuilt from mdast's NORMALIZED `url` plus `title`, so
 *  a destination originally written in angle brackets
 *  (`[d](<[[a b]]>)`) comes back without them. mdast does not record that
 *  spelling, and recovering it would mean slicing the original source,
 *  which would also turn the display back into literal text and undo the
 *  content preservation above. The title IS recorded, so it is kept. */
const degradedLinkNodes = (node: Link): RootContent[] => [
  {type: 'text', value: '['},
  ...(node.children as RootContent[]),
  {type: 'text', value: `](${node.url ?? ''}${node.title ? ` "${node.title}"` : ''})`},
]

/** Stand-in for a node the reassembly pass must treat as opaque. Written as
 *  an ESCAPE, never a literal NUL: one raw NUL byte anywhere in a source file
 *  makes `grep`/`rg` classify the whole file as binary and report no matches
 *  in it at all — silently, which in a repo worked mostly by agents means the
 *  file simply stops being findable. */
const OPAQUE_SENTINEL = '\u0000'

export interface RemarkWikilinksOptions {
  resolveAlias: (alias: string) => string | undefined
}

/** A link destination that opens and closes like a wikilink. Whether it IS one
 *  is `wholeWikilinkAlias`'s call. */
const LINK_URL_RE = /^\[\[.+\]\]$/

/** The alias when `text` is exactly one `[[alias]]` span, else null:
 *  `[[a]][[b]]` and `[[a]]]` also start and end with the delimiters. */
const wholeWikilinkAlias = (text: string): string | null => {
  const [ref] = parseOutermostReferences(text)
  return ref?.startIndex === 0 && ref.endIndex === text.length ? ref.alias : null
}

const buildWikilinkNode = (
  alias: string,
  blockId: string,
  children: RootContent[],
  raw: string,
  hasCustomDisplay: boolean,
): RootContent => ({
  type: 'wikilink',
  value: raw,
  children,
  data: {
    hName: 'wikilink',
    hProperties: {alias, blockId, hasCustomDisplay},
  },
} as unknown as RootContent)

const buildPageEmbedNode = (
  alias: string,
  blockId: string,
  raw: string,
): RootContent => ({
  type: 'pageembed',
  value: raw,
  children: [{type: 'text', value: raw}],
  data: {
    hName: 'pageembed',
    hProperties: {alias, blockId},
  },
} as unknown as RootContent)

/** Whether `node` is a reference an earlier pass built around its own span, so
 *  that its text is the name it already stands for, not text to scan. */
const showsItsOwnName = (node: Parent): boolean => {
  const {type, data} = node as unknown as {type: string; data?: {hProperties?: {hasCustomDisplay?: boolean}}}
  return type === 'pageembed' || (type === 'wikilink' && data?.hProperties?.hasCustomDisplay === false)
}

// GFM autolink-literal runs at the parser stage and converts emails / URLs
// inside `[[…]]` into `link` siblings BEFORE any transformer sees the text.
// This predicate recognizes those nodes so the cross-node reassembly pass
// can treat them as transparent — their source-equivalent text is the
// single child's value.
//
// We distinguish autolink-literals from ordinary markdown links (which also
// produce `link` nodes) by source-range equality: an autolink-literal has
// no surrounding `[]`/`()`/`<>` syntax, so the link's position spans
// exactly the same offsets as its sole text child. The URL pattern is a
// sanity check that guards the (rare) case where both positions are
// absent (e.g. when remark drops positions inside synthesized contexts).
const isAutolinkLiteral = (node: RootContent): node is Link => {
  if (node.type !== 'link') return false
  if (node.children.length !== 1 || node.children[0].type !== 'text') return false

  const linkPos = node.position
  const childPos = node.children[0].position
  const positionsMatch =
    linkPos?.start.offset === childPos?.start.offset
    && linkPos?.end.offset === childPos?.end.offset
  if (!positionsMatch) return false

  const text = (node.children[0] as Literal).value
  const url = node.url ?? ''
  return url === `mailto:${text}`
    || url === `http://${text}`
    || url === `https://${text}`
    || url === text
}

// Text, GFM autolink literals and inline HTML contribute their source text.
// Explicit `[[…]]` delimiters take precedence over complete HTML tokens inside
// the alias; the wikilink emits literal text children before rehype runs.
// HTML outside the span stays available to rehype plugins. Never split an HTML
// token or scan a wikilink wholly inside one (e.g. an attribute or comment).
// Other markdown structures stay opaque so reassembly preserves their marks.
// Text pieces have already had entities and escapes decoded by markdown, so
// this reconstruction is not generally byte-identical to the indexed source.
const childSourceForReassembly = (node: RootContent): {text: string; opaque: boolean} => {
  if (node.type === 'text') return {text: (node as Literal).value, opaque: false}
  if (isAutolinkLiteral(node)) {
    return {text: (node.children[0] as Literal).value, opaque: false}
  }
  if (node.type === 'html') return {text: (node as Literal).value, opaque: false}
  return {text: OPAQUE_SENTINEL, opaque: true}
}

export const remarkWikilinks: Plugin<[RemarkWikilinksOptions?]> = (options) => (tree, file) => {
  const resolve = (alias: string) => options?.resolveAlias?.(alias) ?? ''

  // First pass: rewrite `[display]([[alias]])` markdown links so the display
  // text is preserved as the rendered children of the wikilink.
  visit(tree, 'link', (node: Link, index, parent: Parent | undefined) => {
    if (index === undefined || !parent) return
    const url = node.url ?? ''
    if (!LINK_URL_RE.test(url)) return
    const alias = wholeWikilinkAlias(url)
    if (alias === null) {
      // NOT a bare `return`. By the time this visitor runs, remark has
      // already turned the wrapper into an ordinary `link` node, so
      // declining to claim it leaves a live `<a href="[[alias]]">` in the
      // DOM: the app's anchor component only special-cases EXTERNAL hrefs
      // and react-markdown's default urlTransform passes a colon-less
      // string straight through, so clicking it is a plain relative
      // navigation AWAY from the page. Degrade to literal markup instead:
      // the later passes link whatever references its text does hold.
      const degraded = degradedLinkNodes(node)
      parent.children.splice(index, 1, ...degraded)
      return [SKIP, index + degraded.length]
    }

    parent.children.splice(index, 1, buildWikilinkNode(
      alias,
      resolve(alias),
      node.children as RootContent[],
      `[…](${node.url})`,
      true,
    ))
    return [SKIP, index + 1]
  })

  // Second pass: rewrite `[display]([[alias]])` written as plain text. Order
  // matters — must run before the bare scan, otherwise the bare scan would
  // chew the inner `[[alias]]` and lose the display text wrapper.
  visit(tree, 'text', (node: Literal, index, parent: Parent | undefined) => {
    if (index === undefined || !parent) return

    const src = node.value
    const out: RootContent[] = []
    let last = 0
    // The inner span is found by the SCANNER and the wrapper around it by
    // `linkFormWrapperAround` — the same function the rewriter uses to decide
    // what a pinned replacement may widen over. It used to be a regex whose
    // alias class excluded `[`/`]`, which is narrower than the grammar the
    // scanner accepts: after `closingDelimiterFor` let an alias close its own
    // bracket, `[short]([[Book [x]]])` stopped being recognized here and
    // rendered as literal markup with the author's display text lost. One
    // definition means the two sides cannot disagree again.
    for (const ref of parseOutermostReferences(src)) {
      // `continue` leaves `last` where it was, so a skipped span's text is
      // carried through verbatim by the next match's prefix slice (or the
      // trailing slice) — it renders as the literal markup it is, and a
      // non-wrapped span falls through to the bare scan in pass four.
      if (!ref.alias || !withinAliasCap(ref.alias)) continue
      const wrapper = linkFormWrapperAround(src, ref)
      if (wrapper === null) continue
      if (wrapper.start < last) continue
      if (wrapper.start > last) {
        out.push({type: 'text', value: src.slice(last, wrapper.start)})
      }
      out.push(buildWikilinkNode(
        ref.alias,
        resolve(ref.alias),
        [{type: 'text', value: wrapper.display}],
        src.slice(wrapper.start, wrapper.end),
        true,
      ))
      last = wrapper.end
    }
    if (out.length === 0) return
    if (last < src.length) out.push({type: 'text', value: src.slice(last)})

    parent.children.splice(index, 1, ...out)
    return [SKIP, index + out.length]
  })

  // Third pass: reassemble references that markdown split across sibling
  // nodes: a `[[…]]` GFM autolink-literal broke up, or a `[display](…)` whose
  // display is formatted. For `[[user@example.com]]` the
  // parser emits `text("[[") + link(mailto:…) + text("]]")` before any
  // transformer runs, so no single text node holds the span. Runs before the
  // bare scan, which would chew the inner `[[alias]]` out of its wrapper.
  // We join each parent's children into a source-equivalent string, find
  // one cross-node `[[alias]]` span at a time, splice it back into a
  // single wikilink (or pageembed for `![[…]]`), and re-scan. The
  // re-scan keeps the index mappings consistent after each mutation.
  visit(tree, (node) => {
    const parent = node as Parent
    if (!Array.isArray((parent as {children?: unknown}).children)) return

    while (reassembleOneCrossNodeRef(parent, resolve, String(file))) {
      // Loop until no more cross-node refs remain.
    }
  })

  // Fourth pass: split bare `[[alias]]` spans inside text nodes.
  visit(tree, 'text', (node: Literal, index, parent: Parent | undefined) => {
    if (index === undefined || !parent) return
    if (showsItsOwnName(parent)) return

    const src = node.value
    const refs = parseOutermostReferences(src)
    if (refs.length === 0) return

    const out: RootContent[] = []
    let last = 0
    for (const ref of refs) {
      // `![[alias]]` is a page-embed (Obsidian-style transclusion). When the
      // wikilink is preceded by `!` we consume it together with the bang and
      // emit a pageembed node instead of an inline wikilink.
      const isEmbed = isPageEmbed(src, ref)
      const spanStart = isEmbed ? ref.startIndex - 1 : ref.startIndex
      if (spanStart > last) {
        out.push({type: 'text', value: src.slice(last, spanStart)})
      }
      const raw = src.slice(spanStart, ref.endIndex)
      out.push(isEmbed
        ? buildPageEmbedNode(
            ref.alias,
            resolve(ref.alias),
            raw,
          )
        : buildWikilinkNode(
            ref.alias,
            resolve(ref.alias),
            [{type: 'text', value: ref.alias}],
            raw,
            false,
          ),
      )
      last = ref.endIndex
    }
    if (last < src.length) out.push({type: 'text', value: src.slice(last)})

    parent.children.splice(index, 1, ...out)
    return [SKIP, index + out.length]
  })
}

// Preserve whole parsed nodes; only text may be split at a span boundary.
const sliceChildren = (
  kids: RootContent[],
  pieces: string[],
  starts: number[],
  start: number,
  end: number,
): RootContent[] | null => {
  const out: RootContent[] = []
  for (let i = 0; i < kids.length; i++) {
    const childStart = starts[i]
    const childEnd = childStart + pieces[i].length
    if (childEnd <= start || childStart >= end) continue
    if (start <= childStart && childEnd <= end) {
      out.push(kids[i])
    } else if (kids[i].type === 'text') {
      out.push({type: 'text', value: pieces[i].slice(Math.max(0, start - childStart), end - childStart)})
    } else {
      return null
    }
  }
  return out
}

const reassembleOneCrossNodeRef = (
  parent: Parent,
  resolve: (alias: string) => string,
  source: string,
): boolean => {
  const kids = parent.children as RootContent[]
  if (kids.length < 3) return false

  const pieces: string[] = []
  const starts: number[] = []
  let cursor = 0
  for (const child of kids) {
    starts.push(cursor)
    const {text} = childSourceForReassembly(child)
    pieces.push(text)
    cursor += text.length
  }
  const joined = pieces.join('')
  // No opener means the scanner cannot emit a reference.
  if (!joined.includes('[[')) return false
  const refs = parseOutermostReferences(joined)
  if (refs.length === 0) return false

  // Wrapper delimiters belong to text; parsed display nodes stay atomic.
  const wrapperSource = pieces.map((piece, i) => kids[i].type === 'text'
    ? piece
    : OPAQUE_SENTINEL.repeat(piece.length)).join('')
  for (const ref of refs) {
    const wrapper = linkFormWrapperAround(wrapperSource, ref)
    const isEmbed = isPageEmbed(joined, ref)
    const spanStart = isEmbed ? ref.startIndex - 1 : ref.startIndex
    const aliasNodes = sliceChildren(kids, pieces, starts, spanStart, ref.endIndex)
    if (aliasNodes === null) continue
    // Whole within one text node, wrapper included: another pass's span.
    if (aliasNodes.length < 2 && wrapper === null) continue
    if (aliasNodes.some(child => childSourceForReassembly(child).opaque)) continue

    const htmlIndex = kids.findIndex((child, i) => child.type === 'html' && starts[i] >= spanStart && starts[i] < ref.endIndex)
    if (htmlIndex !== -1) {
      // Keep normalized HTML aliases literal rather than resolve a different
      // indexed name; a full source-to-decoded offset map is out of scope.
      const identity = joined.slice(spanStart, ref.endIndex)
      const htmlOffset = kids[htmlIndex].position?.start.offset
      const sourceStart = htmlOffset === undefined ? undefined : htmlOffset + spanStart - starts[htmlIndex]
      const original = sourceStart === undefined ? undefined : source.slice(sourceStart, sourceStart + identity.length)
      if (original !== identity) continue
    }

    const before = sliceChildren(kids, pieces, starts, 0, wrapper?.start ?? spanStart)
    const display = wrapper
      ? sliceChildren(kids, pieces, starts, wrapper.start + 1, ref.startIndex - 2)
      : [{type: 'text' as const, value: ref.alias}]
    const after = sliceChildren(kids, pieces, starts, wrapper?.end ?? ref.endIndex, joined.length)
    if (before === null || display === null || after === null) continue

    const raw = wrapper ? `[…]([[${ref.alias}]])` : joined.slice(spanStart, ref.endIndex)
    const replacement: RootContent = isEmbed
      ? buildPageEmbedNode(ref.alias, resolve(ref.alias), raw)
      : buildWikilinkNode(ref.alias, resolve(ref.alias), display, raw, wrapper !== null)

    kids.splice(0, kids.length, ...before, replacement, ...after)
    return true
  }

  return false
}
