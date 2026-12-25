// @vitest-environment node
/**
 * Plan guards for the statements that find threads through the target edges:
 * `idx_block_references_target` per target, never an automatic index, nor every
 * edge of the workspace.
 */
import {afterAll, beforeAll, expect, it} from 'vitest'
import {createLargeGraphPlanner, createUnanalyzedPlanner, type TestPlanner} from '@/data/test/largeGraphPlanner'
import {THREAD_BLOCK_LINKS_SQL} from './queries'
import {COMMENTS_RECIPE_SQL, THREAD_IDS_IN_SCOPE_SQL} from './scope'

let planner: TestPlanner
beforeAll(async () => { planner = await createLargeGraphPlanner() }, 30_000)
afterAll(async () => { await planner.cleanup() })

const probesTargetEdges = (plan: readonly string[]): boolean =>
  !plan.some(detail => /AUTOMATIC/.test(detail))
  && plan.some(detail => /SEARCH edge USING .*INDEX idx_block_references_target \(target_id=\?/.test(detail))

it.each([
  ['threadIdsInScope', THREAD_IDS_IN_SCOPE_SQL, ['scope']],
  ['the comments recipe', COMMENTS_RECIPE_SQL, ['scope', '["target"]']],
] as const)('%s finds anchored threads through the target edge index', async (_name, sql, params) => {
  await planner.expectPinned({
    sql,
    params,
    pin: 'CROSS JOIN block_references edge',
    unpinned: 'JOIN block_references edge',
    check: probesTargetEdges,
  })
})

it('the walk down from the threads seeks children by parent and edges by source, with and without stats', async () => {
  const unanalyzed = await createUnanalyzedPlanner()
  try {
    for (const each of [planner, unanalyzed]) {
      const plan = await each.plan(THREAD_BLOCK_LINKS_SQL, ['thread', 'ws', 'thread', 'ws', 'ws'])
      expect(plan).toEqual(expect.arrayContaining([
        expect.stringMatching(/^SEARCH child USING .*\(parent_id=\?/),
        expect.stringMatching(/^SEARCH edge USING .*\(source_id=\?/),
      ]))
      expect(plan.filter(detail => /AUTOMATIC|^SCAN (edge|child|block_types)/.test(detail))).toEqual([])
    }
  } finally { await unanalyzed.cleanup() }
}, 30_000)
