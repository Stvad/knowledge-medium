import type { Root, Text } from 'hast'
import {
  blankLinesBetween,
  type Child,
  drawsAsBlockBox,
  resizeSerializerBreaks,
} from '@/markdown/blockSeparators.js'
import { sourceLinesOfNodes } from '@/markdown/sourceSpan.js'

const breaks = (count: number): Text[] =>
  count === 0 ? [] : [{type: 'text', value: '\n'.repeat(count)}]

/** Newlines that draw `blankLines` lines after `before` under `white-space:
 *  pre-wrap`: one each after a block box, and one more after a line of text,
 *  which the first only ends. */
const breaksAfter = (before: Child | undefined, blankLines: number) =>
  blankLines === 0 || before === undefined || drawsAsBlockBox(before) ? blankLines : blankLines + 1

/** Draws every blank line of the source, so a block reads as many lines as the
 *  editor shows for it. Markdown keeps none at the content's edges and one of
 *  any run between two blocks. Lines inside a node's span are its own and are
 *  not counted again (an unclosed fence runs to the end of the content).
 *
 *  For a block surface only: on an inline one the lines would break the text
 *  around it. Must run after `rehypeTrimBlockSeparators`, which would read
 *  these unpositioned breaks as the serializer's and drop the edge ones.
 *  A selection ending in one maps to no source offset, as one ending in a
 *  separator between paragraphs always has. */
export const rehypeDrawSourceLines = () => (tree: Root) => {
  const whole = tree.position
  if (!whole) return

  if (tree.children.length === 0) {
    // n breaks are n + 1 editor lines, and no node draws any of them.
    const count = whole.end.line - whole.start.line
    tree.children = breaks(count === 0 ? 0 : count + 1)
    return
  }

  resizeSerializerBreaks(tree, (before, after) => breaksAfter(before, blankLinesBetween(before, after)))

  const content = sourceLinesOfNodes(tree.children)
  if (!content) return

  tree.children = [
    ...breaks(content.start - whole.start.line),
    ...tree.children,
    ...breaks(breaksAfter(tree.children.at(-1), whole.end.line - content.end)),
  ]
}
