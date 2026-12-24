// @vitest-environment node
/**
 * Plan guards for the grouped-backlinks candidate statements, under a large
 * graph's planner stats and with no stats at all.
 *
 * Every read of a source's edges must drive from the source ids and seek the
 * `(source_id, …)` primary key. Left free, SQLite drives from every edge of the
 * workspace (a CTE carries no cardinality estimate); with only the order
 * pinned and no stats, it reads every edge of the workspace, or of the target,
 * once per source.
 *
 * The candidates' group rows: left free, SQLite drives from every live block in
 * the workspace and builds an automatic index on the context rows instead of
 * looking up each context block by primary key.
 */
import { afterAll, beforeAll, expect, it } from 'vitest'
import {
  createLargeGraphPlanner,
  createUnanalyzedPlanner,
  type StatOverride,
  type TestPlanner,
} from '@/data/test/largeGraphPlanner'
import {
  SELECT_GROUPED_BACKLINK_ATTRIBUTE_CANDIDATES_SQL,
  SELECT_GROUPED_BACKLINK_CANDIDATES_SQL,
  SELECT_GROUPED_BACKLINK_FIELD_CANDIDATES_SQL,
  SELECT_GROUPED_BACKLINK_TYPE_CANDIDATES_SQL,
} from '../query'

const WS = 'ws-1'
const SOURCE_IDS = JSON.stringify(['s-1', 's-2', 's-3'])
const TARGET_IDS = JSON.stringify(['t-0'])

// `blocks` stats whose per-workspace live-row estimate is far below the
// table's, as `PRAGMA optimize` leaves them after growth under ~10x. Under them
// the planner drives from `idx_blocks_workspace_active`.
const STALE_BLOCKS_STATS: readonly StatOverride[] = [
  ['blocks', 'idx_blocks_workspace_active', '342103 68421'],
]

let planner: TestPlanner
let stalePlanner: TestPlanner
let unanalyzedPlanner: TestPlanner
beforeAll(async () => {
  planner = await createLargeGraphPlanner()
  stalePlanner = await createLargeGraphPlanner({overrides: STALE_BLOCKS_STATS})
  unanalyzedPlanner = await createUnanalyzedPlanner()
}, 30_000)
afterAll(async () => {
  for (const each of [planner, stalePlanner, unanalyzedPlanner]) await each.cleanup()
})

const seeksEdgesBySource = (plan: readonly string[]): boolean =>
  !plan.some(detail => /AUTOMATIC/.test(detail)) &&
  plan.some(detail => /^SEARCH refs USING INDEX sqlite_autoindex_block_references_1 \(source_id=\?/.test(detail))

const INDEX_PIN = ' INDEXED BY sqlite_autoindex_block_references_1'

it.each([
  ['candidates', SELECT_GROUPED_BACKLINK_CANDIDATES_SQL, [SOURCE_IDS, WS, TARGET_IDS, WS]],
  ['field candidates', SELECT_GROUPED_BACKLINK_FIELD_CANDIDATES_SQL, [SOURCE_IDS, WS, TARGET_IDS]],
  ['attribute candidates', SELECT_GROUPED_BACKLINK_ATTRIBUTE_CANDIDATES_SQL, [SOURCE_IDS, WS, 'groupWith', TARGET_IDS]],
  ['type candidates', SELECT_GROUPED_BACKLINK_TYPE_CANDIDATES_SQL, [SOURCE_IDS, WS, WS]],
])('seeks the edges of the %s by source, with and without stats', async (_, sql, params) => {
  expect(await planner.plan(sql, params)).toSatisfy(seeksEdgesBySource)
  expect(await stalePlanner.plan(sql, params)).toSatisfy(seeksEdgesBySource)
  await unanalyzedPlanner.expectPinned({sql, params, pin: INDEX_PIN, unpinned: '', check: seeksEdgesBySource})
})

it('drives the candidates walk from the chain, not from every workspace edge', async () => {
  await planner.expectPinned({
    sql: SELECT_GROUPED_BACKLINK_CANDIDATES_SQL,
    params: [SOURCE_IDS, WS, TARGET_IDS, WS],
    pin: 'CROSS JOIN block_references refs',
    unpinned: 'JOIN block_references refs',
    check: seeksEdgesBySource,
  })
})

it('looks up each context block of the candidates by primary key, with and without stats', async () => {
  const params = [SOURCE_IDS, WS, TARGET_IDS, WS]
  const seeksGroupBlockById = (plan: readonly string[]): boolean =>
    !plan.some(detail => /AUTOMATIC/.test(detail)) &&
    plan.some(detail => /^SEARCH group_block USING INDEX sqlite_autoindex_blocks_1 \(id=\?\) LEFT-JOIN$/.test(detail))
  expect(await planner.plan(SELECT_GROUPED_BACKLINK_CANDIDATES_SQL, params)).toSatisfy(seeksGroupBlockById)
  expect(await unanalyzedPlanner.plan(SELECT_GROUPED_BACKLINK_CANDIDATES_SQL, params)).toSatisfy(seeksGroupBlockById)
  await stalePlanner.expectPinned({
    sql: SELECT_GROUPED_BACKLINK_CANDIDATES_SQL,
    params,
    pin: 'LEFT JOIN blocks group_block',
    unpinned: 'JOIN blocks group_block',
    check: seeksGroupBlockById,
  })
})

it('seeks the field candidates once per source, not once per source and target', async () => {
  await planner.expectPinned({
    sql: SELECT_GROUPED_BACKLINK_FIELD_CANDIDATES_SQL,
    params: [SOURCE_IDS, WS, TARGET_IDS],
    pin: 'AND +refs.target_id IN',
    unpinned: 'AND refs.target_id IN',
    check: plan => plan.some(detail => /^SEARCH refs USING .*sqlite_autoindex_block_references_1 \(source_id=\?\)/.test(detail)),
  })
})
