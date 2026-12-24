// @vitest-environment node
/**
 * The reads every outline row makes, as one render wave sends them: many child
 * listings and many single-row loads in one microtask. The transport is
 * `readBatch.test.ts`'s; here, that the wave shares a statement and each caller
 * still gets exactly what its own statement would have given it.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, type PropertyChildrenView } from '@/data/api'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { createLargeGraphPlanner, createUnanalyzedPlanner } from '@/data/test/largeGraphPlanner'
import { childRows, SELECT_LIVE_BLOCKS_BY_ID_SQL } from './blockReads'
import {
  CHILDREN_IDS_SQL,
  CHILDREN_SQL,
  NO_REGISTRY_OUTLINE_SKIP_PARAMS,
  NO_REGISTRY_RECOGNITION_PARAMS,
  NON_HIDDEN_CHILDREN_IDS_SQL,
  NON_HIDDEN_CHILDREN_SQL,
  VISIBLE_CHILDREN_IDS_SQL,
  VISIBLE_CHILDREN_SQL,
} from './treeQueries'

const WS = 'ws-1'
const PARENTS = ['p-b', 'p-a', 'p-empty', 'p-c', 'p-missing']
const VIEWS: PropertyChildrenView[] = ['all', 'none', 'non-hidden']

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })

let repo: Repo
beforeEach(async () => {
  await resetTestDb(shared.db)
  const {repo: writer} = createTestRepo({db: shared.db})
  await writer.tx(async tx => {
    for (const id of ['p-a', 'p-b', 'p-c', 'p-empty']) {
      await tx.create({id, workspaceId: WS, parentId: null, orderKey: id, content: id})
    }
    // Order keys interleave across parents, and tie within one.
    for (const [id, parentId, orderKey] of [
      ['a-2', 'p-a', 'a2'], ['a-0', 'p-a', 'a0'], ['a-4', 'p-a', 'a4'],
      ['b-tie-2', 'p-b', 'a1'], ['b-tie-1', 'p-b', 'a1'], ['b-0', 'p-b', 'a0'],
      ['c-gone', 'p-c', 'a0'], ['c-3', 'p-c', 'a3'],
    ]) await tx.create({id, workspaceId: WS, parentId, orderKey, content: id})
  }, {scope: ChangeScope.BlockDefault})
  await writer.tx(tx => tx.delete('c-gone'), {scope: ChangeScope.BlockDefault})
  // A second repo over the same rows: nothing cached, no handle resolved.
  repo = createTestRepo({db: shared.db}).repo
})
afterEach(() => {
  expect(repo.cache.openReadFences, 'every read closes its fence').toBe(0)
  vi.restoreAllMocks()
})

/** The statements `run` sends through the repo's db. */
const statementsOf = async (run: () => Promise<unknown>): Promise<number> => {
  const spies = (['getAll', 'getOptional', 'get'] as const).map(method => vi.spyOn(shared.db, method))
  await run()
  const count = spies.reduce((sum, spy) => sum + spy.mock.calls.length, 0)
  for (const spy of spies) spy.mockRestore()
  return count
}

const CHILDREN = [['b-0', 'b-tie-1', 'b-tie-2'], ['a-0', 'a-2', 'a-4'], [], ['c-3'], []]

describe('child listings of one wave', () => {
  const listings: [string, (id: string, propertyChildren: PropertyChildrenView) => Promise<string[]>][] = [
    ['ids', (id, propertyChildren) => repo.query.childIds({id, propertyChildren}).load()],
    ['hydrated ids', (id, propertyChildren) => repo.query.childIds({id, hydrate: true, propertyChildren}).load()],
    ['rows', async (id, propertyChildren) => (await repo.query.children({id, propertyChildren}).load()).map(row => row.id)],
  ]
  it.each(listings.flatMap(([shape, list]) => VIEWS.map(view => [shape, view, list] as const)))(
    '%s of the %s view share a statement, each parent\'s in its own order', async (_shape, view, list) => {
      let answers: string[][] = []
      expect(await statementsOf(async () => {
        answers = await Promise.all(PARENTS.map(id => list(id, view)))
      })).toBe(1)
      expect(answers).toEqual(CHILDREN)
    })

  it('answers different views of one parent separately', async () => {
    expect(await statementsOf(() => Promise.all(VIEWS.map(propertyChildren =>
      repo.query.childIds({id: 'p-a', propertyChildren}).load())))).toBe(VIEWS.length)
  })

  it('answers the ids and the rows of one view separately', async () => {
    const [ids, rows] = await Promise.all([
      repo.query.childIds({id: 'p-a', propertyChildren: 'none'}).load(),
      repo.query.children({id: 'p-a', propertyChildren: 'none'}).load(),
    ])
    expect(ids).toEqual(['a-0', 'a-2', 'a-4'])
    expect(rows.map(row => row.content)).toEqual(['a-0', 'a-2', 'a-4'])
  })

  it('answers one view under different params separately', async () => {
    const sql = `SELECT id, parent_id FROM blocks
      WHERE parent_id IN (SELECT value FROM json_each(?)) AND order_key >= ? ORDER BY order_key`
    const from = async (orderKey: string) =>
      (await childRows(repo.db, 'p-a', {sql, params: [orderKey]})).map(row => row.id)
    expect(await Promise.all([from('a2'), from('a4')])).toEqual([['a-2', 'a-4'], ['a-4']])
  })
})

describe('single-row loads of one wave', () => {
  it('share a statement, and tell a missing or deleted row from a live one', async () => {
    const ids = ['a-0', 'gone', 'p-b', 'c-gone']
    let rows: unknown[] = []
    expect(await statementsOf(async () => {
      rows = await Promise.all(ids.map(id => repo.load(id)))
    })).toBe(1)

    expect(rows).toEqual([
      expect.objectContaining({id: 'a-0', content: 'a-0'}), null, expect.objectContaining({id: 'p-b'}), null,
    ])
    expect(ids.map(id => repo.cache.isMissing(id))).toEqual([false, true, false, true])
    expect(repo.cache.getSnapshot('a-0')?.content).toBe('a-0')
  })

  it('cost a lone load one statement', async () => {
    expect(await statementsOf(() => repo.load('a-0'))).toBe(1)
  })
})

describe('a write that lands while a wave\'s statement is in flight', () => {
  const arriveDuringNextRead = async (id: string) => {
    const before = (await createTestRepo({db: shared.db}).repo.load(id))!
    const read = shared.db.getAll.bind(shared.db) as (...args: unknown[]) => Promise<unknown>
    vi.spyOn(shared.db, 'getAll').mockImplementationOnce((async (...args: unknown[]) => {
      const rows = await read(...args)
      applySyncInvalidation(repo.cache, repo.handleStore, new Map([
        [id, {before, after: {...before, content: 'newer', updatedAt: before.updatedAt + 1}}],
      ]))
      return rows
    }) as never)
  }

  it('is not overwritten by any of the loads', async () => {
    await arriveDuringNextRead('a-2')
    await Promise.all(['a-0', 'a-2', 'b-0'].map(id => repo.load(id)))
    expect(repo.cache.getSnapshot('a-2')?.content).toBe('newer')
    expect(repo.cache.getSnapshot('b-0')?.content).toBe('b-0')
  })

  it('is not overwritten by any of the child listings', async () => {
    await arriveDuringNextRead('a-2')
    await Promise.all(['p-b', 'p-a'].map(id => repo.query.childIds({id, hydrate: true}).load()))
    expect(repo.cache.getSnapshot('a-2')?.content).toBe('newer')
    expect(repo.cache.getSnapshot('b-0')?.content).toBe('b-0')
  })
})

it('a failed statement fails its wave, and only its wave', async () => {
  vi.spyOn(shared.db, 'getAll').mockRejectedValueOnce(new Error('disk'))
  const settled = await Promise.allSettled(['a-0', 'b-0'].map(id => repo.load(id)))
  expect(settled.map(result => result.status)).toEqual(['rejected', 'rejected'])
  expect((await repo.load('a-0'))?.id).toBe('a-0')
})

describe('plans, with and without stats', () => {
  const planners = [createLargeGraphPlanner, createUnanalyzedPlanner]
  const IDS = JSON.stringify(['a', 'b'])

  it('every listing seeks each parent in the order index, with no sort', async () => {
    for (const create of planners) {
      const planner = await create()
      for (const [sql, params] of [
        [CHILDREN_SQL, []], [CHILDREN_IDS_SQL, []],
        [VISIBLE_CHILDREN_SQL, NO_REGISTRY_RECOGNITION_PARAMS], [VISIBLE_CHILDREN_IDS_SQL, NO_REGISTRY_RECOGNITION_PARAMS],
        [NON_HIDDEN_CHILDREN_SQL, NO_REGISTRY_OUTLINE_SKIP_PARAMS], [NON_HIDDEN_CHILDREN_IDS_SQL, NO_REGISTRY_OUTLINE_SKIP_PARAMS],
      ] as const) {
        const plan = await planner.plan(sql, [IDS, ...params])
        expect(plan[0]).toMatch(/^SEARCH blocks USING (COVERING )?INDEX idx_blocks_parent_order \(parent_id=\?\)$/)
        expect(plan.filter(detail => /TEMP B-TREE/.test(detail))).toEqual([])
      }
      await planner.cleanup()
    }
  }, 30_000)

  it('the row load seeks each id by primary key', async () => {
    for (const create of planners) {
      const planner = await create()
      expect((await planner.plan(SELECT_LIVE_BLOCKS_BY_ID_SQL, [IDS]))[0])
        .toBe('SEARCH blocks USING INDEX sqlite_autoindex_blocks_1 (id=?)')
      await planner.cleanup()
    }
  }, 30_000)
})
