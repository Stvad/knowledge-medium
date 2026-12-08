import type { Root, Text } from 'hast'
import { sourceSpanOfNodes } from '@/markdown/sourceSpan.js'

const breaksIn = (text: string) => text.split('\n').length - 1

const lines = (count: number): Text[] =>
  count === 0 ? [] : [{type: 'text', value: '\n'.repeat(count)}]

/** Draws the blank lines at the content's edges, which the parser drops, so a
 *  block reads as many lines as the editor shows for it. Under the surface's
 *  `white-space: pre-wrap` each `\n` in a text node beside a block draws one
 *  line. Breaks inside a node's span are its own to draw (an unclosed fence
 *  runs to the end of the content) and are not counted again.
 *
 *  For a block surface only: on an inline one the lines would break the text
 *  around it. The node carries no position, as its value is the lines and not
 *  their source, so it must run after `rehypeTrimBlockSeparators`, which reads
 *  an unpositioned break beside a block as the serializer's. */
export const rehypeKeepEdgeLines = () => (tree: Root, file: {value?: unknown}) => {
  const source = typeof file.value === 'string' ? file.value : ''

  if (tree.children.length === 0) {
    // Nothing else draws a line here, so n breaks are n + 1 lines.
    const count = breaksIn(source)
    tree.children = lines(count === 0 ? 0 : count + 1)
    return
  }

  const span = sourceSpanOfNodes(tree.children)
  const start = span?.start.offset
  const end = span?.end.offset
  if (start === undefined || end === undefined) return

  tree.children = [
    ...lines(breaksIn(source.slice(0, start))),
    ...tree.children,
    ...lines(breaksIn(source.slice(end))),
  ]
}
