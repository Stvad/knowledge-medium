// @vitest-environment node
/**
 * Plan guards for the statements that find threads through the target edges:
 * `idx_block_references_target` per target, never an automatic index, nor every
 * edge of the workspace.
 */
import {afterAll, beforeAll, expect, it} from 'vitest'
import {createLargeGraphPlanner, createUnanalyzedPlanner, type TestPlanner} from '@/data/test/largeGraphPlanner'
import {COMMENT_SOURCES_SQL} from './commentSourceBatch'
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

it('the comment sources walk seeks edges by target and blocks by id, with and without stats', async () => {
  const unanalyzed = await createUnanalyzedPlanner()
  try {
    for (const each of [planner, unanalyzed]) {
      const plan = await each.plan(COMMENT_SOURCES_SQL, ['["target"]', 'ws', 'thread', 'ws', 'thread', 'ws'])
      expect(plan).toContain('SEARCH edge USING INDEX idx_block_references_target (target_id=? AND workspace_id=?)')
      expect(plan).toContain('SEARCH source USING INDEX sqlite_autoindex_blocks_1 (id=?)')
      expect(plan).toContain('SEARCH parent USING INDEX sqlite_autoindex_blocks_1 (id=?)')
      expect(plan.filter(detail => /AUTOMATIC|^SCAN (edge|source|parent)/.test(detail))).toEqual([])
    }
  } finally { await unanalyzed.cleanup() }
}, 30_000)
