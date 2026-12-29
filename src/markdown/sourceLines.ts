import type { Root, Text } from 'hast'
import { type Child, drawsAsBlockBox, resizeSerializerBreaks } from '@/markdown/blockSeparators.js'
import { sourceLinesOf, sourceLinesOfNodes } from '@/markdown/sourceSpan.js'

/** A line with nothing on it but whitespace, or a quote's marker: `>` alone is
 *  how a quote writes its blank line. */
const BLANK_LINE = /^[\s>]*$/

/** The line endings the parser numbers lines by. */
const LINE_ENDING = /\r\n|\r|\n/

const breaks = (count: number): Text[] =>
  count === 0 ? [] : [{type: 'text', value: '\n'.repeat(count)}]

/** Newlines that draw `blankLines` lines after `before` under `white-space:
 *  break-spaces`: one each after a block box, and one more after a line of text,
 *  which the first only ends. */
const breaksAfter = (before: Child | undefined, blankLines: number) =>
  blankLines === 0 || before === undefined || drawsAsBlockBox(before) ? blankLines : blankLines + 1

/** Draws every blank line of the source, so a block reads as tall as the
 *  editor shows it. Markdown keeps none at the content's edges and one of any
 *  run between two blocks. Only BLANK lines count: a line that renders nothing
 *  (a link definition) is not one. Lines inside a node's span are its own and
 *  are not counted again (an unclosed fence runs to the end of the content).
 *
 *  For a block surface only: on an inline one the lines would break the text
 *  around it. Must run after `rehypeTrimBlockSeparators`, which would read
 *  these unpositioned breaks as the serializer's and drop the edge ones.
 *  A selection ending in one maps to no source offset, as one ending in a
 *  separator between paragraphs always has. */
export const rehypeDrawSourceLines = () => (tree: Root, file: {value?: unknown}) => {
  const whole = tree.position
  if (!whole || typeof file.value !== 'string') return

  const lines = file.value.split(LINE_ENDING)
  // Lines are 1-based and both ends inclusive; an empty range counts none.
  const blankLines = (first: number, last: number) =>
    lines.slice(first - 1, Math.max(first - 1, last)).filter(line => BLANK_LINE.test(line)).length
  const blankLinesBetween = (before: Child | undefined, after: Child | undefined) => {
    const from = sourceLinesOf(before)
    const to = sourceLinesOf(after)
    return from === undefined || to === undefined ? 0 : blankLines(from.end + 1, to.start - 1)
  }

  if (tree.children.length === 0) {
    // No node draws a line here, and the surface draws one line anyway.
    const count = blankLines(whole.start.line, whole.end.line)
    tree.children = breaks(count > 1 ? count : 0)
    return
  }

  resizeSerializerBreaks(tree, (before, after) => breaksAfter(before, blankLinesBetween(before, after)))

  const content = sourceLinesOfNodes(tree.children)
  if (!content) return

  tree.children = [
    ...breaks(blankLines(whole.start.line, content.start - 1)),
    ...tree.children,
    ...breaks(breaksAfter(tree.children.at(-1), blankLines(content.end + 1, whole.end.line))),
  ]
}
