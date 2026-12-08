import type { Nodes } from 'hast'

type Position = NonNullable<Nodes['position']>
type Point = Position['start']

const precedes = (a: Point, b: Point) =>
  a.line < b.line || (a.line === b.line && a.column < b.column)

/** The source the nodes cover, from the first start to the last end. */
export const sourceSpanOfNodes = (nodes: readonly Nodes[]): Position | undefined =>
  nodes.map(sourceSpanOf).reduce<Position | undefined>((acc, span) => {
    if (!span) return acc
    if (!acc) return span

    return {
      start: precedes(span.start, acc.start) ? span.start : acc.start,
      end: precedes(acc.end, span.end) ? span.end : acc.end,
    }
  }, undefined)

/** The source a node covers — its own span, or its descendants' when the node
 *  itself was generated around authored content (mdast-to-hast wraps footnote
 *  definitions in a `<section>` of its own making). Undefined for a node with
 *  no span anywhere beneath it, which is wholly synthesized. */
export const sourceSpanOf = (node: Nodes | undefined): Position | undefined => {
  if (!node) return undefined
  if (node.position) return node.position

  return 'children' in node ? sourceSpanOfNodes(node.children) : undefined
}
