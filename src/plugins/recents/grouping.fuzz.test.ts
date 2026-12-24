// @vitest-environment node
/**
 * Fuzz suite for `groupRecentActivity`. See `src/test/fuzz.ts` for smoke/deep
 * tier mechanics and `docs/fuzzing.md` for conventions.
 *
 * What the Recents feed needs: every edit shows up exactly once, under a title
 * it really sits below in its own workspace, in an entry whose edits belong to
 * one session, newest first — and each entry has a render key of its own.
 * Loose edits on a page read as one visit to it per session.
 *
 * Worlds are random parent maps (cycles and cross-workspace edges included,
 * both reachable through sync-applied writes). Every expectation is read off
 * the generated world, none off the folds.
 */
import fc from 'fast-check'
import {describe, expect, it} from 'vitest'
import type {BlockData} from '@/data/api'
import {PAGE_TYPE} from '@/data/blockTypes'
import {getBlockTypes, typesProp} from '@/data/properties'
import {fuzzParams, fuzzTestTimeout, isSmokeTier} from '@/test/fuzz'
import {groupRecentActivity, recentGroupKey, type RecentActivityGroup} from './grouping'

const MINUTE = 60 * 1000
const T0 = 1_700_000_000_000

const nodeArb = fc.record({
  workspaceId: fc.oneof(
    {weight: 6, arbitrary: fc.constant('ws')},
    {weight: 1, arbitrary: fc.constant('other')},
  ),
  page: fc.oneof(
    {weight: 3, arbitrary: fc.constant(false)},
    {weight: 1, arbitrary: fc.constant(true)},
  ),
  // Ten-minute steps, so ties, the exact gap and both sides of it all occur.
  editedStepsAgo: fc.option(fc.integer({min: 0, max: 12}), {nil: undefined, freq: 4}),
  /** Picks the parent: usually an earlier node, rarely any node at all. */
  parentPick: fc.nat(),
  parentKind: fc.oneof(
    {weight: 6, arbitrary: fc.constant('earlier' as const)},
    {weight: 2, arbitrary: fc.constant('root' as const)},
    {weight: 1, arbitrary: fc.constant('any' as const)},
  ),
})

const worldArb = fc.record({
  nodes: fc.array(nodeArb, {minLength: 1, maxLength: 12}),
  gapSteps: fc.constantFrom(0, 1, 3),
  /** Order among rows edited at the same instant. */
  tieBreak: fc.array(fc.nat(), {minLength: 12, maxLength: 12}),
})

type World = typeof worldArb extends fc.Arbitrary<infer W> ? W : never

const build = ({nodes, tieBreak}: World) => {
  const data = nodes.map((node, i): BlockData => {
    const at = T0 - (node.editedStepsAgo ?? 0) * 10 * MINUTE
    return {
      id: `n${i}`,
      workspaceId: node.workspaceId,
      parentId: null,
      orderKey: 'a0',
      content: `n${i}`,
      properties: node.page ? {[typesProp.name]: typesProp.codec.encode([PAGE_TYPE])} : {},
      references: [],
      createdAt: T0,
      updatedAt: at,
      userUpdatedAt: at,
      createdBy: 'u',
      updatedBy: 'u',
      deleted: false,
    }
  })
  const parentOf = nodes.map((node, i): number | null => {
    if (node.parentKind === 'any') return node.parentPick % nodes.length
    if (node.parentKind === 'root' || i === 0) return null
    return node.parentPick % i
  })
  /** Leaf-to-root, self excluded, each block once. */
  const chain = (i: number): BlockData[] => {
    const seen = new Set([i])
    const out: BlockData[] = []
    for (let p = parentOf[i]; p !== null && !seen.has(p); p = parentOf[p]) {
      seen.add(p)
      out.push(data[p])
    }
    return out
  }
  const edited = nodes.flatMap((node, i) => node.editedStepsAgo === undefined ? [] : [i])
  const rows = [...edited]
    .sort((a, b) => data[b].userUpdatedAt! - data[a].userUpdatedAt! || tieBreak[a] - tieBreak[b])
    .map(i => data[i])
  const ancestorsById = new Map(edited.map(i => [data[i].id, chain(i)] as const))
  const byId = new Map(data.map(block => [block.id, block]))

  /** The part of the row's chain that is a path through its own workspace. */
  const ownChain = (id: string): BlockData[] => {
    const out: BlockData[] = []
    for (const ancestor of ancestorsById.get(id)!) {
      if (ancestor.workspaceId !== byId.get(id)!.workspaceId) break
      out.push(ancestor)
    }
    return out
  }
  return {rows, ancestorsById, byId, ownChain}
}

const editsOf = (group: RecentActivityGroup): string[] =>
  group.anchorEdited ? [group.anchorId, ...group.memberIds] : [...group.memberIds]

describe('groupRecentActivity', () => {
  it('lists every edit once, under a title of its own, one session per entry', () => {
    const seen = {merged: 0, context: 0, truncated: 0, cycle: 0, samePageTwice: 0, anchorJoins: 0}
    fc.assert(
      fc.property(worldArb, world => {
        const {rows, ancestorsById, byId, ownChain} = build(world)
        const gap = world.gapSteps * 10 * MINUTE
        const groups = groupRecentActivity(rows, ancestorsById, {sessionGapMs: gap})
        const isPageId = (id: string) => getBlockTypes(byId.get(id)!).includes(PAGE_TYPE)
        const at = (id: string) => byId.get(id)!.userUpdatedAt!
        const rowIds = new Set(rows.map(r => r.id))

        // Conservation: nothing dropped, nothing listed twice.
        expect(groups.flatMap(editsOf).sort()).toEqual([...rowIds].sort())

        expect(new Set(groups.map(recentGroupKey)).size).toBe(groups.length)

        const groupOf = new Map<string, RecentActivityGroup>()
        for (const group of groups) {
          expect(group.memberIds).not.toContain(group.anchorId)
          const edits = editsOf(group)
          for (const id of edits) {
            groupOf.set(id, group)
            if (id === group.anchorId) continue
            expect(ownChain(id).map(a => a.id)).toContain(group.anchorId)
          }
          const times = edits.map(at).sort((a, b) => b - a)
          expect(group.lastEditedAt).toBe(times[0])
          times.slice(1).forEach((t, i) => expect(times[i] - t).toBeLessThanOrEqual(gap))
          expect(group.memberIds.map(at)).toEqual(group.memberIds.map(at).sort((a, b) => b - a))

          if (!group.anchorEdited) seen.context++
          if (edits.length > 2 && group.anchorEdited) seen.anchorJoins++
          if (edits.length > 1) seen.merged++
        }
        expect(groups.map(g => g.lastEditedAt))
          .toEqual(groups.map(g => g.lastEditedAt).sort((a, b) => b - a))
        if (new Set(groups.map(g => g.anchorId)).size < groups.length) seen.samePageTwice++

        // An entry titled by a block nobody edited is a page gathering the
        // edits beneath it: never another page's own edit, and one per session.
        const context = groups.filter(g => !g.anchorEdited)
        for (const [i, newer] of context.entries()) {
          expect(isPageId(newer.anchorId)).toBe(true)
          expect(newer.memberIds.filter(isPageId)).toEqual([])
          const older = context.slice(i + 1).find(g => g.anchorId === newer.anchorId)
          if (older) expect(Math.min(...newer.memberIds.map(at)) - older.lastEditedAt).toBeGreaterThan(gap)
        }

        for (const row of rows) {
          // A tree edited together reads as one entry.
          const above = ownChain(row.id).find(a => rowIds.has(a.id))
          if (above && Math.abs(at(above.id) - at(row.id)) <= gap) {
            expect(groupOf.get(row.id)).toBe(groupOf.get(above.id))
          } else if (above) {
            // It does not reach past that edit to a block further up: it
            // heads its own entry, or one for a page.
            const {anchorId} = groupOf.get(row.id)!
            if (anchorId !== row.id) expect(isPageId(anchorId)).toBe(true)
          }
          const full = ancestorsById.get(row.id)!
          if (ownChain(row.id).length < full.length) seen.truncated++
          if (full.some(a => ancestorsById.get(a.id)?.some(b => b.id === row.id))) seen.cycle++
        }
      }),
      fuzzParams(500),
    )
    if (!isSmokeTier()) return
    for (const count of Object.values(seen)) expect(count).toBeGreaterThan(0)
  }, fuzzTestTimeout())
})
