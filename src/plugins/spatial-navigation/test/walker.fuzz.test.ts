// @vitest-environment jsdom
/**
 * Fuzz suite for the walker's vertical movement over random layouts: columns
 * of stacked panels, nested block shells behind arbitrary wrapper chrome,
 * lanes beside a panel's content, and rows the walk must not land on.
 *
 * The expectation is the generator's own record of what it emitted, in the
 * order it emitted it. A panel move reaches the adjacent panel of the stack
 * and no further, so an adjacent panel with no row of its own is an edge.
 *
 * jsdom, not happy-dom: happy-dom runs out of memory over a deep run's many
 * rebuilt documents.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { verticalNeighbor } from '@/plugins/spatial-navigation/walker.js'
import { PANEL_LANE_ATTRIBUTE } from '@/utils/panelLanes.js'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'

interface NodeSpec {
  kind: 'row' | 'wrapper' | 'lane'
  surface: string | undefined
  /** A shell that names no render scope, so it is no occurrence. */
  unscoped: boolean
  lane: string
  children: NodeSpec[]
}

const nodeArb: fc.Arbitrary<NodeSpec> = fc.letrec<{node: NodeSpec}>(tie => ({
  node: fc.record({
    kind: fc.oneof(
      {arbitrary: fc.constant('row' as const), weight: 6},
      {arbitrary: fc.constant('wrapper' as const), weight: 2},
      {arbitrary: fc.constant('lane' as const), weight: 1},
    ),
    surface: fc.constantFrom(undefined, undefined, 'outline', 'backlink', 'breadcrumb'),
    unscoped: fc.integer({min: 0, max: 9}).map(n => n === 0),
    lane: fc.constantFrom('memo', 'aside'),
    children: fc.oneof(
      {depthSize: 'small', withCrossShrink: true},
      fc.constant<NodeSpec[]>([]),
      fc.array(tie('node'), {maxLength: 3}),
    ),
  }),
})).node

const layoutArb = fc.record({
  columns: fc.array(
    fc.array(fc.array(nodeArb, {maxLength: 4}), {minLength: 1, maxLength: 3}),
    {minLength: 1, maxLength: 2},
  ),
  excluded: fc.constantFrom(['breadcrumb'], ['breadcrumb', 'backlink'], []),
})

interface Row {
  el: HTMLElement
  column: number
  panel: number
  /** '' is the panel's own content. */
  lane: string
  navigable: boolean
  ancestors: Set<HTMLElement>
}

const build = (columns: NodeSpec[][][], excluded: ReadonlySet<string>) => {
  document.body.innerHTML = ''
  const rows: Row[] = []
  let next = 0
  const element = (parent: HTMLElement, attributes: Record<string, string> = {}) => {
    const el = document.createElement('div')
    for (const [name, value] of Object.entries(attributes)) el.setAttribute(name, value)
    parent.appendChild(el)
    return el
  }
  columns.forEach((panels, column) => {
    const columnEl = element(document.body, {'data-layout-column-id': `c${column}`})
    panels.forEach((nodes, panel) => {
      // Stacked panels sit in wrappers of their own inside the column.
      const panelEl = element(element(columnEl), {'data-panel-id': `c${column}p${panel}`})
      const visit = (node: NodeSpec, parent: HTMLElement, lane: string, ancestors: Set<HTMLElement>) => {
        if (node.kind === 'row') {
          const id = `b${next++}`
          const el = element(parent, {'data-block-nav-item': 'true', 'data-block-id': id})
          if (!node.unscoped) el.setAttribute('data-render-scope-id', `scope:${id}`)
          if (node.surface) el.setAttribute('data-block-surface', node.surface)
          rows.push({
            el, column, panel, lane, ancestors,
            navigable: !node.unscoped && !(node.surface && excluded.has(node.surface)),
          })
          const inside = new Set([...ancestors, el])
          for (const child of node.children) visit(child, el, lane, inside)
          return
        }
        const isLane = node.kind === 'lane'
        const el = element(parent, isLane ? {[PANEL_LANE_ATTRIBUTE]: node.lane} : {})
        for (const child of node.children) visit(child, el, isLane ? node.lane : lane, ancestors)
      }
      for (const node of nodes) visit(node, panelEl, '', new Set())
    })
  })
  return rows
}

const expectedNeighbor = (
  rows: readonly Row[],
  from: Row,
  direction: 'up' | 'down',
  descend: boolean,
): Row | undefined => {
  const peers = rows.filter(r =>
    r.navigable && r.column === from.column && r.panel === from.panel && r.lane === from.lane)
  const at = peers.indexOf(from)
  const within = direction === 'down'
    ? peers.slice(at + 1).find(r => descend || !r.ancestors.has(from.el))
    : peers[at - 1]
  if (within || from.lane !== '') return within
  const panel = from.panel + (direction === 'down' ? 1 : -1)
  const beyond = rows.filter(r =>
    r.navigable && r.column === from.column && r.panel === panel && r.lane === '')
  return direction === 'down' ? beyond[0] : beyond.at(-1)
}

describe('verticalNeighbor', () => {
  it('steps to the next row of its lane, then into the adjacent stacked panel', () => {
    const reached = {
      within: 0, crossedDown: 0, crossedUp: 0, edge: 0, inLane: 0, laneEdge: 0,
      skippedExcluded: 0, skippedDescendants: 0, unwalkable: 0,
    }
    fc.assert(
      fc.property(layoutArb, ({columns, excluded}) => {
        const surfaces = new Set(excluded)
        const rows = build(columns, surfaces)
        for (const from of rows) {
          // A row the walk cannot stand on has no neighbour.
          if (!from.navigable) {
            reached.unwalkable++
            expect(verticalNeighbor(from.el, 'down', surfaces)).toBeNull()
            expect(verticalNeighbor(from.el, 'up', surfaces)).toBeNull()
            continue
          }
          for (const [direction, descend] of [['up', true], ['down', true], ['down', false]] as const) {
            const expected = expectedNeighbor(rows, from, direction, descend)
            const actual = verticalNeighbor(from.el, direction, surfaces, descend)
            expect(actual?.dataset.blockId ?? null).toBe(expected?.el.dataset.blockId ?? null)

            if (!expected) {
              reached[from.lane ? 'laneEdge' : 'edge']++
              continue
            }
            if (expected.panel !== from.panel) reached[direction === 'down' ? 'crossedDown' : 'crossedUp']++
            else {
              reached[from.lane ? 'inLane' : 'within']++
              const between = rows.slice(
                Math.min(rows.indexOf(from), rows.indexOf(expected)) + 1,
                Math.max(rows.indexOf(from), rows.indexOf(expected)),
              )
              if (between.some(r => !r.navigable)) reached.skippedExcluded++
              if (!descend && between.some(r => r.ancestors.has(from.el))) reached.skippedDescendants++
            }
          }
        }
      }),
      fuzzParams(500),
    )
    if (!isSmokeTier()) return
    for (const [shape, count] of Object.entries(reached)) {
      expect(count, `never reached: ${shape}`).toBeGreaterThan(0)
    }
  }, fuzzTestTimeout())
})
