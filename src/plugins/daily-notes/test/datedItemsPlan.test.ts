// @vitest-environment node
import { afterAll, beforeAll, expect, it } from 'vitest'
import { createLargeGraphPlanner, createUnanalyzedPlanner, type TestPlanner } from '@/data/test/largeGraphPlanner'
import { SELECT_LINKS_SQL } from '../datedItemsQuery'

let planner: TestPlanner
let unanalyzedPlanner: TestPlanner
beforeAll(async () => {
  planner = await createLargeGraphPlanner()
  unanalyzedPlanner = await createUnanalyzedPlanner()
}, 30_000)
afterAll(async () => {
  for (const each of [planner, unanalyzedPlanner]) await each.cleanup()
})

it('seeks the links of each source by source, with and without stats', async () => {
  const params = [JSON.stringify(['t-1', 't-2']), JSON.stringify(['s-1', 's-2']), 'ws-1', 'daily-note']
  const seeksBySource = (plan: readonly string[]): boolean =>
    plan.some(detail => /^SEARCH r USING INDEX sqlite_autoindex_block_references_1 \(source_id=\?/.test(detail))
  expect(await planner.plan(SELECT_LINKS_SQL, params)).toSatisfy(seeksBySource)
  await unanalyzedPlanner.expectPinned({
    sql: SELECT_LINKS_SQL,
    params,
    pin: ' INDEXED BY sqlite_autoindex_block_references_1',
    unpinned: '',
    check: seeksBySource,
  })
})
