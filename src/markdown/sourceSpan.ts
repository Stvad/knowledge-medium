import type { Nodes } from 'hast'

export interface SourceLines {
  start: number
  end: number
}

/** The source lines the nodes cover, from the first start to the last end. */
export const sourceLinesOfNodes = (nodes: readonly Nodes[]): SourceLines | undefined => {
  const spans = nodes.map(sourceLinesOf).filter(span => span !== undefined)

  return spans.length === 0
    ? undefined
    : {start: Math.min(...spans.map(s => s.start)), end: Math.max(...spans.map(s => s.end))}
}

/** The source lines a node covers — its own span, or its descendants' when the
 *  node itself was generated around authored content (mdast-to-hast wraps
 *  footnote definitions in a `<section>` of its own making). Undefined for a
 *  node with no span anywhere beneath it, which is wholly synthesized. */
export const sourceLinesOf = (node: Nodes | undefined): SourceLines | undefined => {
  if (!node) return undefined
  if (node.position) return {start: node.position.start.line, end: node.position.end.line}

  return 'children' in node ? sourceLinesOfNodes(node.children) : undefined
}
