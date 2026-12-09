import type { ElementContent, Nodes, Root, RootContent, Text } from 'hast'
import { visit } from 'unist-util-visit'
import { sourceLinesOf } from '@/markdown/sourceSpan.js'

export type Child = RootContent | ElementContent

/** Tags `mdast-util-to-hast` can emit as a container's BLOCK children — the
 *  only positions where it pretty-prints, and so the test for whether a break
 *  is its own. A remark plugin that splits a text node leaves unpositioned
 *  slices too, but among INLINE siblings; reading those as layout deletes
 *  authored text. An unknown tag therefore falls on the inline side, where a
 *  stray blank line is cosmetic and a deletion is not. */
const BLOCK_TAGS = new Set([
  'blockquote', 'div', 'dl', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'hr', 'li', 'ol', 'p', 'pre', 'section', 'table', 'ul',
])

const RAW_TAG = /^\s*<\/?([a-z][a-z0-9-]*)/i

/** Raw HTML never became an element, so its own tag is the only thing that
 *  says whether the serializer pretty-printed around it. Unparseable or
 *  unlisted counts as inline, the safe side: a stray blank line beside raw
 *  inline HTML in a quote is cosmetic, and deleting a newline between it and
 *  a plugin's split text is not. */
const isBlockRaw = (value: string) => {
  const tag = RAW_TAG.exec(value)?.[1]?.toLowerCase()

  return tag !== undefined && BLOCK_TAGS.has(tag)
}

const isBlock = (node: Child | undefined) =>
  node?.type === 'raw' ? isBlockRaw(node.value) : drawsAsBlockBox(node)

/** A line break the serializer inserted between block children.
 *
 *  Only the block-neighbour test is load-bearing; the position and line-break
 *  tests are DEFENCE IN DEPTH, kept because the predicate is asymmetric — a
 *  false positive deletes text someone typed, a false negative leaves a blank
 *  line. They also say directly what makes a break the serializer's: authored
 *  whitespace carries a position, and a plugin's own synthesized whitespace is
 *  a space rather than a break. */
const isSerializerBreak = (node: Child, before: Child | undefined, after: Child | undefined): node is Text =>
  node.type === 'text' && !node.position &&
  node.value.trim() === '' && node.value.includes('\n') &&
  (isBlock(before) || isBlock(after))

/** How many blank lines the source had between these two nodes. Nodes with no
 *  span anywhere beneath them are wholly synthesized and report none.
 *
 *  A node the serializer MOVED reports a span from before its new neighbour
 *  (a footnote definition written above its reference is emitted below it),
 *  so there is no authored boundary here to read and the break goes. Accepted
 *  rather than guessed at: the question is ill-posed, and the cost is one
 *  blank line above a footnote list. */
export const blankLinesBetween = (before: Child | undefined, after: Child | undefined) => {
  const from = sourceLinesOf(before)
  const to = sourceLinesOf(after)

  return from === undefined || to === undefined ? 0 : Math.max(0, to.start - from.end - 1)
}

/** Whether the node draws as a block box, rather than in a line of text. Raw
 *  HTML is never parsed into elements here, so it draws as its own text. */
export const drawsAsBlockBox = (node: Child | undefined) =>
  node?.type === 'element' && BLOCK_TAGS.has(node.tagName)

type BreaksFor = (before: Child | undefined, after: Child | undefined) => number

const resizedChildren = <T extends Child>(children: T[], breaksFor: BreaksFor): T[] =>
  children.flatMap((child, index) => {
    const before = children[index - 1]
    const after = children[index + 1]
    if (!isSerializerBreak(child, before, after)) return [child]

    const count = breaksFor(before, after)
    return count === 0 ? [] : [{...child, value: '\n'.repeat(count)}]
  })

/** Rewrites every serializer break to `breaksFor(before, after)` newlines,
 *  dropping it at 0. The one walk both the trim and a block surface's line
 *  drawing size breaks with, so both read the same breaks as the serializer's. */
export const resizeSerializerBreaks = (tree: Root, breaksFor: BreaksFor) => {
  visit(tree, (node: Nodes) => {
    if (node.type === 'root' || node.type === 'element') {
      node.children = resizedChildren(node.children, breaksFor)
    }
  })
}

/** `mdast-util-to-hast` pretty-prints, separating a container's block children
 *  with `"\n"` text nodes of its own. Content renders with `white-space:
 *  pre-wrap`, so each one draws a real blank line — around a quote, between
 *  list rows.
 *
 *  Drop the serializer's, keep the author's, and keep those two questions
 *  apart: WHICH breaks are the serializer's is structural, WHETHER a blank
 *  line belongs is answered by the source positions. Never infer the second
 *  from the tags either side — intent is in the source, not in what happens
 *  to sit around it. How MANY lines to draw is a block surface's question
 *  (`rehypeDrawSourceLines`); here a kept break stays one line, so an inline
 *  surface never breaks its sentence more than once.
 *
 *  Preflight zeroes block margins, so a kept break is the only thing drawing
 *  the line the author wrote. */
export const rehypeTrimBlockSeparators = () => (tree: Root) =>
  resizeSerializerBreaks(tree, (before, after) => Math.min(1, blankLinesBetween(before, after)))
