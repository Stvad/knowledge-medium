// @vitest-environment node
/**
 * Fuzz suite for the block-drag projection.
 *
 * 1. `findSlot` against a linear-scan statement of its docblock, on rows with
 *    arbitrary (overlapping, zero-height) geometry and arbitrary dragged and
 *    deferred rows.
 * 2. The drop as its consumer sees it: `findSlot` + `projectDrop` over an
 *    outline tree laid out top to bottom, then the returned move applied to
 *    that tree (dragged blocks leave, then land at {parentId, position}, as
 *    `moveBlocksTo` does). The outline it renders afterwards must show the
 *    moved blocks in the pointed-at gap, at the projected depth.
 */
import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { fuzzParams, fuzzTestTimeout, isSmokeTier } from '@/test/fuzz'
import { findSlot, projectDrop, type DropRow, type Slot, type SlotRows } from './projection.ts'

// ──── findSlot vs a linear scan ────

interface Line {
  step: number
  own: number
  under: number
  excluded: boolean
  deferred: boolean
}

const lineArb: fc.Arbitrary<Line> = fc.record({
  step: fc.integer({min: 0, max: 24}),
  own: fc.integer({min: 0, max: 24}),
  under: fc.oneof(fc.constant(0), fc.integer({min: 0, max: 80})),
  excluded: fc.boolean(),
  deferred: fc.boolean().chain(a => fc.boolean().map(b => a && b)),
})

/** A pointer y aimed at one row's boundaries, so ties are common. */
const aimArb = fc.record({
  row: fc.nat({max: 30}),
  at: fc.constantFrom('top', 'mid', 'ownBottom', 'bottom'),
  off: fc.constantFrom(-60, -1, -0.5, 0, 0.5, 1, 60),
})

const scanSlot = (rows: SlotRows, y: number): Slot | null => {
  const all = Array.from({length: rows.count}, (_, i) => i)
  if (all.length === 0) return null
  const under = all.filter(i => rows.top(i) <= y).at(-1) ?? 0
  const included = all.filter(i => !rows.isExcluded(i))
  const before = (i: number) => included.filter(j => j < i).at(-1)
  const after = (i: number) => included.find(j => j > i) ?? null
  const gapAfter = (above: number | undefined, below: number | null): Slot | null =>
    above === undefined ? null : {above, below}

  let slot: Slot | null
  if (rows.isExcluded(under)) {
    slot = y < rows.bottom(under) ? null : gapAfter(before(under), after(under))
  } else if (under > 0 && y < (rows.top(under) + rows.ownBottom(under)) / 2) {
    slot = gapAfter(before(under), under)
  } else {
    slot = {above: under, below: after(under)}
  }
  const beside = slot && [slot.above, slot.below].some(i => i !== null && rows.isDeferred(i))
  return beside ? null : slot
}

describe('findSlot', () => {
  it('agrees with a linear scan of the rows', () => {
    fc.assert(
      fc.property(fc.array(lineArb, {maxLength: 12}), aimArb, (lines, aim) => {
        let cursor = 0
        const tops = lines.map(l => (cursor += l.step))
        const rows: SlotRows = {
          count: lines.length,
          top: i => tops[i]!,
          ownBottom: i => tops[i]! + lines[i]!.own,
          bottom: i => tops[i]! + lines[i]!.own + lines[i]!.under,
          isExcluded: i => lines[i]!.excluded,
          isDeferred: i => lines[i]!.deferred,
        }
        const k = lines.length ? aim.row % lines.length : 0
        const base = !lines.length ? 0 : {
          top: rows.top(k),
          mid: (rows.top(k) + rows.ownBottom(k)) / 2,
          ownBottom: rows.ownBottom(k),
          bottom: rows.bottom(k),
        }[aim.at]
        const y = base + aim.off
        expect(findSlot(rows, y)).toEqual(scanSlot(rows, y))
      }),
      fuzzParams(3000),
    )
  }, fuzzTestTimeout())
})

// ──── the drop, applied to the outline it was projected from ────

interface Node {
  id: string
  children: Node[]
  collapsed: boolean
}

interface Shape {
  kids: Shape[]
  collapsed: boolean
  dragged: boolean
  deferred: boolean
  own: number
  footer: number
}

const rarely = fc.integer({min: 0, max: 5}).map(n => n === 0)

const shapeArb: fc.Arbitrary<Shape> = fc.letrec<{node: Shape}>(tie => ({
  node: fc.record({
    kids: fc.oneof(
      {depthSize: 'small', withCrossShrink: true},
      fc.constant<Shape[]>([]),
      fc.array(tie('node'), {maxLength: 3}),
    ),
    collapsed: rarely,
    dragged: rarely,
    deferred: rarely,
    own: fc.integer({min: 2, max: 30}),
    footer: fc.oneof(fc.constant(0), fc.integer({min: 0, max: 40})),
  }),
})).node

interface Rendered extends DropRow {
  top: number
  ownBottom: number
  bottom: number
  excluded: boolean
  deferred: boolean
}

interface Outline {
  root: Node
  rows: Rendered[]
  dragged: Set<string>
}

const layOut = (shape: Shape, indent: number): Outline => {
  let next = 0
  let y = 0
  const rows: Rendered[] = []
  const dragged = new Set<string>()
  const visit = (s: Shape, chain: string[], visible: boolean, inDragged: boolean): Node => {
    const id = `n${next++}`
    const isRoot = chain.length === 0
    const node: Node = {id, children: [], collapsed: !isRoot && s.collapsed}
    if (!isRoot && s.dragged) dragged.add(id)
    const excluded = inDragged || dragged.has(id)
    let row: Rendered | undefined
    if (visible) {
      row = {
        id,
        depth: chain.length,
        ancestorIds: chain,
        x: 10 + indent * chain.length,
        top: y,
        ownBottom: y + s.own,
        bottom: 0,
        excluded,
        // A placeholder renders nothing under it.
        deferred: !isRoot && s.deferred && (node.collapsed || s.kids.length === 0),
      }
      rows.push(row)
      y += s.own
    }
    for (const kid of s.kids) {
      node.children.push(visit(kid, [...chain, id], visible && !node.collapsed, excluded))
    }
    if (row) {
      y += s.footer
      row.bottom = y
    }
    return node
  }
  const root = visit(shape, [], true, false)
  return {root, rows, dragged}
}

const slotRowsOf = (rows: readonly Rendered[]): SlotRows => ({
  count: rows.length,
  top: i => rows[i]!.top,
  ownBottom: i => rows[i]!.ownBottom,
  bottom: i => rows[i]!.bottom,
  isExcluded: i => rows[i]!.excluded,
  isDeferred: i => rows[i]!.deferred,
})

const findNode = (node: Node, id: string): Node | undefined =>
  node.id === id ? node : node.children.map(c => findNode(c, id)).find(Boolean)

const flatten = (node: Node, depth = 0): {id: string; depth: number}[] => [
  {id: node.id, depth},
  ...(node.collapsed ? [] : node.children.flatMap(c => flatten(c, depth + 1))),
]

const pointerArb = fc.record({
  row: fc.nat({max: 60}),
  // Fraction down the row's own line, or past it into what it renders below.
  down: fc.integer({min: 0, max: 99}).map(n => n / 100),
  belowLine: rarely,
  // In indents from the root's column, so most land on or between real columns.
  column: fc.integer({min: -200, max: 700}).map(n => n / 100),
  indent: fc.integer({min: 8, max: 60}),
})

describe('a drop applied to the outline', () => {
  it('lands in the pointed-at gap at the projected depth', () => {
    const reached = {
      drops: 0, lowerHalf: 0, outdented: 0, between: 0, nested: 0,
      pastDragged: 0, overDragged: 0, overDeferred: 0,
    }
    fc.assert(
      fc.property(shapeArb, pointerArb, (shape, pointer) => {
        const {root, rows, dragged} = layOut(shape, pointer.indent)
        const k = pointer.row % rows.length
        const hit = rows[k]!
        const past = pointer.belowLine && hit.bottom > hit.ownBottom
        const [from, to] = past ? [hit.ownBottom, hit.bottom] : [hit.top, hit.ownBottom]
        const y = from + pointer.down * (to - from)
        const slot = findSlot(slotRowsOf(rows), y)

        // Judged on a row's own line, where which row is pointed at is not in question.
        const onOwnLine = !past
        if (onOwnLine && hit.excluded) {
          reached.overDragged++
          expect(slot).toBeNull()
          return
        }
        if (onOwnLine && hit.deferred) {
          reached.overDeferred++
          expect(slot).toBeNull()
          return
        }
        if (!slot) return
        const above = rows[slot.above]!
        const below = slot.below === null ? null : rows[slot.below]!
        if (onOwnLine) {
          const upper = y < (hit.top + hit.ownBottom) / 2 && k > 0
          expect((upper ? below : above)?.id).toBe(hit.id)
          if (!upper && pointer.down >= 0.5) reached.lowerHalf++
        }
        expect([above.excluded, above.deferred, below?.excluded, below?.deferred])
          .toEqual([false, false, below ? false : undefined, below ? false : undefined])

        const x = 10 + pointer.column * pointer.indent
        const {depth, parentId, position} = projectDrop(above, below, x, pointer.indent)

        // No allowed column is nearer the pointer than the chosen one.
        const distance = (d: number) => Math.abs(x - (above.x + (d - above.depth) * pointer.indent))
        for (let d = below?.depth ?? 1; d <= above.depth + 1; d++) {
          expect(distance(depth)).toBeLessThanOrEqual(distance(d) + 1e-9)
        }

        // Apply the move: dragged subtrees leave, then land together.
        const tree = structuredClone(root)
        const moved: Node[] = []
        const detach = (node: Node) => {
          node.children = node.children.filter(child => {
            if (!dragged.has(child.id)) {
              detach(child)
              return true
            }
            moved.push(child)
            return false
          })
        }
        detach(tree)
        if (!moved.length) moved.push({id: 'new', children: [], collapsed: false})

        const parent = findNode(tree, parentId)
        expect(parent, 'the destination is not inside a dragged subtree').toBeDefined()
        parent!.collapsed = false
        let index = 0
        if (position.kind === 'after') {
          index = parent!.children.findIndex(c => c.id === position.siblingId) + 1
          expect(index, 'the sibling is a child of the destination').toBeGreaterThan(0)
        } else {
          expect(position.kind).toBe('first')
        }
        parent!.children.splice(index, 0, ...moved)

        const after = flatten(tree)
        const movedIds = new Set(moved.map(m => m.id))
        expect(after.filter(r => movedIds.has(r.id)).map(r => r.depth)).toEqual(moved.map(() => depth))

        // Among the rows that were visible before and stay put.
        const stayed = new Set(rows.filter(r => !r.excluded).map(r => r.id))
        const order = after.map(r => r.id).filter(id => stayed.has(id) || movedIds.has(id))
        const at = order.indexOf(moved[0]!.id)
        expect(order.slice(at, at + moved.length)).toEqual(moved.map(m => m.id))
        expect(order[at - 1]).toBe(above.id)
        expect(order[at + moved.length]).toBe(below?.id)

        reached.drops++
        if (depth < above.depth) reached.outdented++
        if (depth === above.depth + 1) reached.nested++
        if (depth > (below?.depth ?? 1) && depth < above.depth + 1) reached.between++
        if (below && slot.below! - slot.above > 1) reached.pastDragged++
      }),
      fuzzParams(3000),
    )
    if (!isSmokeTier()) return
    for (const [shapeName, count] of Object.entries(reached)) {
      expect(count, `never reached: ${shapeName}`).toBeGreaterThan(0)
    }
  }, fuzzTestTimeout())
})
