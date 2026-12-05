/**
 * A read that took its SQL snapshot before a cache write from outside any read
 * (a sync arrival, a local commit, a repair), and writes its rows into the
 * cache after it, carries the row's previous state, while a sync arrival may
 * have left a row nothing held out of the cache. The read must write the
 * latest such write instead, so a load still leaves every row it read in the
 * cache, current.
 *
 * Each test interposes the arrival between the read's SQL and its cache write
 * by wrapping the db call the read path makes.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineQuery, type BlockData } from '@/data/api'
import { queriesFacet } from '@/data/facets'
import { kernelDataExtension } from '@/data/kernelDataExtension.js'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import type { SyncSnapshot } from '@/data/internals/syncObserver/materialize'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import { resolveFacetRuntimeSync } from '@/facets/facet'
import type { Repo } from '@/data/repo'

let sharedDb: TestDb
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { await resetTestDb(sharedDb.db) })

const WS = 'ws-1'
let repo: Repo
afterEach(() => {
  expect(repo.cache.openReadFences, 'every read closes its fence').toBe(0)
})

/** Seed `parent` > `child` through a first Repo; `repo` becomes a second Repo
 *  over the same db, whose cache has never seen either row. */
const seedColdRepo = async (): Promise<{parent: BlockData; child: BlockData}> => {
  const {repo: writer} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  await writer.tx(async tx => {
    await tx.create({id: 'parent', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'parent'})
    await tx.create({id: 'child', workspaceId: WS, parentId: 'parent', orderKey: 'a0', content: 'before'})
  }, {scope: 'block-default'})
  const parent = writer.cache.getSnapshot('parent')!
  const child = writer.cache.getSnapshot('child')!
  repo = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}}).repo
  expect(repo.cache.getSnapshot('child'), 'precondition: the reading repo is cold').toBeUndefined()
  return {parent, child}
}

const arrive = (id: string, snap: SyncSnapshot) =>
  applySyncInvalidation(repo.cache, repo.handleStore, new Map([[id, snap]]))

const newer = (row: BlockData, content: string): BlockData =>
  ({...row, content, updatedAt: row.updatedAt + 1})

/** Run `arrival` (awaited) after the next call of `method` has read, before
 *  its caller sees the rows. */
const arriveAfterNextRead = (method: 'getOptional' | 'getAll', arrival: () => unknown) => {
  const original = repo.db[method].bind(repo.db) as (...a: unknown[]) => Promise<unknown>
  vi.spyOn(repo.db, method).mockImplementationOnce((async (...args: unknown[]) => {
    const rows = await original(...args)
    await arrival()
    return rows
  }) as never)
}

describe('a cache write during a read', () => {
  it('leaves repo.load\'s row cached at the arrival\'s version', async () => {
    const {child} = await seedColdRepo()
    arriveAfterNextRead('getOptional', () => arrive('child', {before: child, after: newer(child, 'after')}))

    await repo.load('child')

    expect(repo.cache.getSnapshot('child')?.content).toBe('after')
  })

  it('leaves an ancestor repo.load read cached at the arrival\'s version', async () => {
    const {parent} = await seedColdRepo()
    await repo.load('child')
    // The ancestor walk is the next getAll after the row read.
    arriveAfterNextRead('getAll', () => arrive('parent', {before: parent, after: newer(parent, 'renamed')}))

    await repo.load('child', {ancestors: true})

    expect(repo.cache.getSnapshot('parent')?.content).toBe('renamed')
  })

  it('leaves a repo.load child read cached at the arrival\'s version', async () => {
    const {child} = await seedColdRepo()
    await repo.load('parent')
    arriveAfterNextRead('getAll', () => arrive('child', {before: child, after: newer(child, 'after')}))

    await repo.load('parent', {children: true})

    expect(repo.cache.getSnapshot('child')?.content).toBe('after')
  })

  it('keeps repo.load from reviving a row the arrival removed', async () => {
    const {child} = await seedColdRepo()
    arriveAfterNextRead('getOptional', () => arrive('child', {before: child, after: null}))

    await repo.load('child')

    expect(repo.cache.getSnapshot('child')).toBeUndefined()
    expect(repo.cache.isMissing('child')).toBe(true)
  })

  it('keeps repo.load from marking missing a row the arrival created', async () => {
    const {parent} = await seedColdRepo()
    const created: BlockData = {...parent, id: 'late', parentId: 'parent', content: 'late'}
    arriveAfterNextRead('getOptional', () => arrive('late', {before: null, after: created}))

    await repo.load('late')

    expect(repo.cache.isMissing('late')).toBe(false)
    expect(repo.cache.getSnapshot('late')?.content).toBe('late')
  })

  it('leaves a query\'s row cached at the arrival\'s version', async () => {
    const {child} = await seedColdRepo()
    arriveAfterNextRead('getAll', () => arrive('child', {before: child, after: newer(child, 'after')}))

    await repo.query.children({id: 'parent'}).load()

    expect(repo.cache.getSnapshot('child')?.content).toBe('after')
  })

  it('leaves a composed subquery\'s row cached at the arrival\'s version', async () => {
    const {child} = await seedColdRepo()
    const composed = defineQuery<{id: string}, number>({
      name: 'plugin:composedChildren',
      argsSchema: z.object({id: z.string()}),
      resultSchema: z.number(),
      resolve: async ({id}, ctx) => (await ctx.run('core.children', {id})).length,
    })
    repo.setFacetRuntime(resolveFacetRuntimeSync([
      kernelDataExtension,
      queriesFacet.of(composed, {source: 'plugin'}),
    ]))
    arriveAfterNextRead('getAll', () => arrive('child', {before: child, after: newer(child, 'after')}))

    await repo.runQuery('plugin:composedChildren', {id: 'parent'})

    expect(repo.cache.getSnapshot('child')?.content).toBe('after')
  })

  it('writes a local commit made after a recorded sync removal, not the removal', async () => {
    const {child} = await seedColdRepo()
    await repo.load('parent')
    arriveAfterNextRead('getAll', async () => {
      arrive('child', {before: child, after: null})
      await repo.tx(tx => tx.update('child', {content: 'restored'}), {scope: 'block-default'})
    })

    await repo.load('parent', {children: true})

    expect(repo.cache.isMissing('child')).toBe(false)
    expect(repo.cache.getSnapshot('child')?.content).toBe('restored')
  })

  it('keeps repo.load from marking missing a row a local commit created', async () => {
    await seedColdRepo()
    arriveAfterNextRead('getOptional', () => repo.tx(
      tx => tx.create({id: 'late', workspaceId: WS, parentId: 'parent', orderKey: 'a1', content: 'late'}),
      {scope: 'block-default'},
    ))

    await repo.load('late')

    expect(repo.cache.getSnapshot('late')?.content).toBe('late')
  })

  it('leaves repo.load\'s row cached at a repair made during the read', async () => {
    const {child} = await seedColdRepo()
    // A repair keeps updated_at, so the read's copy carries the same stamp.
    const repaired = {...child, referenceTargetId: 'parent'}
    arriveAfterNextRead('getOptional', () => repo.cache.applyRepair(repaired))

    await repo.load('child')

    expect(repo.cache.getSnapshot('child')?.referenceTargetId).toBe('parent')
  })

  it('closes the fence of a query that throws', async () => {
    await seedColdRepo()
    vi.spyOn(repo.db, 'getAll').mockRejectedValueOnce(new Error('read failed'))

    await expect(repo.query.children({id: 'parent'}).load()).rejects.toThrow('read failed')
  })
})
