/**
 * A read that took its SQL snapshot before a sync arrival, and writes its rows
 * into the cache after the arrival, carries the row's previous state. The
 * arrival either took the cache to the newer row or (for a row nothing held)
 * left it cold; either way the read's copy must not reach the cache.
 *
 * Each test interposes the arrival between the read's SQL and its cache write
 * by wrapping the one db call the read path makes.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import type { BlockData } from '@/data/api'
import { applySyncInvalidation } from '@/data/internals/syncObserver/invalidate'
import type { SyncSnapshot } from '@/data/internals/syncObserver/materialize'
import { createTestDb, resetTestDb, type TestDb } from '@/data/test/createTestDb'
import { createTestRepo } from '@/data/test/createTestRepo'
import type { Repo } from '@/data/repo'

let sharedDb: TestDb
beforeAll(async () => { sharedDb = await createTestDb() })
afterAll(async () => { await sharedDb.cleanup() })
beforeEach(async () => { await resetTestDb(sharedDb.db) })

const WS = 'ws-1'

/** Seed `parent` with one child `child` through a first Repo, then hand back a
 *  second Repo over the same db, whose cache has never seen either row. */
const coldRepoWithChild = async (): Promise<{repo: Repo; child: BlockData}> => {
  const {repo: writer} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  await writer.tx(async tx => {
    await tx.create({id: 'parent', workspaceId: WS, parentId: null, orderKey: 'a0', content: 'parent'})
    await tx.create({id: 'child', workspaceId: WS, parentId: 'parent', orderKey: 'a0', content: 'before'})
  }, {scope: 'block-default'})
  const child = writer.cache.getSnapshot('child')!
  const {repo} = createTestRepo({db: sharedDb.db, user: {id: 'user-1'}})
  expect(repo.cache.getSnapshot('child'), 'precondition: the reading repo is cold').toBeUndefined()
  return {repo, child}
}

const arrive = (repo: Repo, id: string, snap: SyncSnapshot) =>
  applySyncInvalidation(repo.cache, repo.handleStore, new Map([[id, snap]]))

/** Run `arrival` after the next call of `method` has read, before its caller
 *  sees the rows. */
const arriveAfterNextRead = (
  repo: Repo,
  method: 'getOptional' | 'getAll',
  arrival: () => void,
) => {
  const original = repo.db[method].bind(repo.db) as (...a: unknown[]) => Promise<unknown>
  vi.spyOn(repo.db, method).mockImplementationOnce((async (...args: unknown[]) => {
    const rows = await original(...args)
    arrival()
    return rows
  }) as never)
}

describe('a sync arrival during a read', () => {
  it('keeps repo.load from caching the pre-arrival row', async () => {
    const {repo, child} = await coldRepoWithChild()
    const after = {...child, content: 'after', updatedAt: child.updatedAt + 1}
    arriveAfterNextRead(repo, 'getOptional', () => arrive(repo, 'child', {before: child, after}))

    await repo.load('child')

    expect(repo.cache.getSnapshot('child')?.content).not.toBe('before')
  })

  it('keeps repo.load from reviving a row the arrival removed', async () => {
    const {repo, child} = await coldRepoWithChild()
    arriveAfterNextRead(repo, 'getOptional', () => arrive(repo, 'child', {before: child, after: null}))

    await repo.load('child')

    expect(repo.cache.getSnapshot('child')).toBeUndefined()
    expect(repo.cache.isMissing('child')).toBe(true)
  })

  it('keeps repo.load from marking missing a row the arrival created', async () => {
    const {repo} = await coldRepoWithChild()
    const created: BlockData = {
      ...(await repo.load('parent'))!,
      id: 'late', parentId: 'parent', content: 'late',
    }
    repo.cache.subscribe('late', () => {})
    arriveAfterNextRead(repo, 'getOptional', () => arrive(repo, 'late', {before: null, after: created}))

    await repo.load('late')

    expect(repo.cache.isMissing('late')).toBe(false)
    expect(repo.cache.getSnapshot('late')?.content).toBe('late')
  })

  it('keeps a query from caching the pre-arrival row', async () => {
    const {repo, child} = await coldRepoWithChild()
    const after = {...child, content: 'after', updatedAt: child.updatedAt + 1}
    arriveAfterNextRead(repo, 'getAll', () => arrive(repo, 'child', {before: child, after}))

    await repo.query.children({id: 'parent'}).load()

    expect(repo.cache.getSnapshot('child')?.content).not.toBe('before')
  })
})
