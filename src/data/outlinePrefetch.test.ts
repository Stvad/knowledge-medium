// @vitest-environment node
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { ChangeScope, type PropertyChildrenView } from '@/data/api'
import { isCollapsedProp } from '@/data/properties'
import { NO_PROPERTY_DISPLAY_SCOPE, propertyDisplayProp } from '@/data/propertyDisplayMode'
import type { Repo } from '@/data/repo'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { renderedChildIds } from '@/data/visibleChildren'
import { PREFETCHED_ROWS, prefetchOutline } from './outlinePrefetch'

const WS = 'ws-1'

let shared: TestDb
beforeAll(async () => { shared = await createTestDb() })
afterAll(async () => { await shared.cleanup() })

let writer: Repo
/** Over the same rows, with nothing cached and no handle resolved. */
let repo: Repo
beforeEach(async () => {
  await resetTestDb(shared.db)
  writer = createTestRepo({db: shared.db}).repo
  repo = createTestRepo({db: shared.db}).repo
})
afterEach(() => { vi.restoreAllMocks() })

interface Row { collapsed?: boolean; view?: PropertyChildrenView; children?: Outline }
type Outline = Record<string, Row>

/** Creates `outline` below a page called `page`. */
const createPage = (outline: Outline, page: Row = {}): Promise<unknown> => writer.tx(async tx => {
  let created = 0
  const create = async (parentId: string | null, rows: Outline): Promise<void> => {
    for (const [id, {collapsed, view, children = {}}] of Object.entries(rows)) {
      await tx.create({
        id, workspaceId: WS, parentId, content: id, orderKey: `a${String(created++).padStart(4, '0')}`,
        properties: {
          ...(collapsed ? {[isCollapsedProp.name]: true} : {}),
          ...(view ? {[propertyDisplayProp.name]: view} : {}),
        },
      })
      await create(id, children)
    }
  }
  await create(null, {page: {...page, children: outline}})
}, {scope: ChangeScope.BlockDefault})

const flat = (prefix: string, count: number): Outline =>
  Object.fromEntries(Array.from({length: count}, (_, i) => [`${prefix}${i}`, {}]))

const prefetch = (scope = NO_PROPERTY_DISPLAY_SCOPE, signal = new AbortController().signal) =>
  prefetchOutline(repo.block('page'), scope, signal)

const isRead = (id: string, view: PropertyChildrenView = 'none'): boolean =>
  renderedChildIds(repo.block(id), view).status() === 'ready'

const statements = () => vi.spyOn(shared.db, 'getAll')

describe('prefetchOutline', () => {
  it('reads the lists of every level, one statement each', async () => {
    await createPage({a: {children: {a1: {children: {a11: {}}}}}, b: {children: {b1: {}}}})
    const getAll = statements()
    await prefetch()
    expect(['page', 'a', 'b', 'a1', 'b1', 'a11'].filter(id => !isRead(id))).toEqual([])
    // The page's own row, then a list statement for each of its four levels.
    expect(getAll).toHaveBeenCalledTimes(5)
  })

  it('reads the lists of the surface\'s property display, a row\'s own setting over it', async () => {
    await createPage({a: {}, b: {view: 'all'}})
    await prefetch({childBacked: true, workspace: 'inherit', panel: 'inherit'})
    expect([isRead('page', 'non-hidden'), isRead('a', 'non-hidden'), isRead('b', 'all')]).toEqual([true, true, true])
    expect([isRead('page'), isRead('a'), isRead('b', 'non-hidden')]).toEqual([false, false, false])
  })

  it('reads the page\'s list under the page\'s own setting', async () => {
    await createPage({a: {}}, {view: 'all'})
    await prefetch({childBacked: true, workspace: 'inherit', panel: 'inherit'})
    expect([isRead('page', 'all'), isRead('page', 'non-hidden')]).toEqual([true, false])
  })

  it('reads a collapsed row\'s own list and none below it', async () => {
    await createPage({shut: {collapsed: true, children: {under: {}}}, open: {children: {shown: {}}}})
    await prefetch()
    expect([isRead('shut'), isRead('shown'), isRead('under')]).toEqual([true, true, false])
  })

  it('reads a collapsed page as the panel draws it, open', async () => {
    await createPage({a: {}}, {collapsed: true})
    await prefetch()
    expect(isRead('a')).toBe(true)
  })

  it('stops at the first rows of a long page', async () => {
    await createPage(flat('row', PREFETCHED_ROWS + 1))
    await prefetch()
    expect(isRead(`row${PREFETCHED_ROWS - 1}`)).toBe(true)
    expect(isRead(`row${PREFETCHED_ROWS}`)).toBe(false)
  })

  it('counts nested rows, so those below a long branch are not read under', async () => {
    await createPage({long: {children: flat('in', PREFETCHED_ROWS)}, after: {children: {below: {}}}})
    await prefetch()
    expect(isRead(`in${PREFETCHED_ROWS - 2}`)).toBe(true)
    expect(isRead(`in${PREFETCHED_ROWS - 1}`)).toBe(false)
    expect(isRead('below')).toBe(false)
  })

  it('reads nothing for a page still held, however many of its rows were mounted', async () => {
    await createPage({a: {}, b: {}})
    await repo.load('page')
    await Promise.all(['page', 'a'].map(id => renderedChildIds(repo.block(id), 'none').load()))
    const getAll = statements()
    await prefetch()
    expect(getAll).not.toHaveBeenCalled()
  })

  it('reads a page whose root was a collapsed row of the page being left', async () => {
    await createPage({a: {}})
    await renderedChildIds(repo.block('page'), 'none').load()
    await prefetch()
    expect(isRead('a')).toBe(true)
  })

  it('reads no further level once aborted', async () => {
    await createPage({a: {children: {a1: {}}}})
    const abort = new AbortController()
    await repo.load('page')
    const read = shared.db.getAll.bind(shared.db)
    statements().mockImplementationOnce((...args) => {
      abort.abort()
      return read(...args)
    })
    await prefetch(NO_PROPERTY_DISPLAY_SCOPE, abort.signal)
    expect([isRead('page'), isRead('a')]).toEqual([true, false])
  })

  it('leaves a failed read for the rows to make', async () => {
    await createPage({a: {}})
    await repo.load('page')
    statements().mockRejectedValueOnce(new Error('disk'))
    await prefetch()
    expect(await renderedChildIds(repo.block('page'), 'none').load()).toEqual(['a'])
  })
})
