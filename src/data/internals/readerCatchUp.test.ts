// @vitest-environment node
/**
 * Which reads catch up first. Whether the catch-up closes the gap on the real
 * database is `src/data/test/readAfterWrite.browser.test.ts`; this file covers
 * the cases that test cannot reach, such as a write that bypasses this tab's
 * write lock.
 */
import type { LockContext } from '@powersync/common'
import { describe, expect, it } from 'vitest'
import { makeFakeAdapter } from '@/data/test/fakePowerSyncStack'
import { catchUpReadersAfterWrites } from './readerCatchUp'

const CATCH_UP = [
  'read:execute:PRAGMA wal_read_latest=1',
  'read:execute:SELECT 1 FROM sqlite_schema LIMIT 1',
  'read:execute:PRAGMA wal_read_latest=0',
]
const QUERY = 'read:getOptional:SELECT 1'

const pool = () => {
  const writer = makeFakeAdapter()
  const reader = makeFakeAdapter()
  catchUpReadersAfterWrites({writer: writer.adapter, additionalReaders: [reader.adapter]})
  const read = () => reader.adapter.readLock(ctx => ctx.getOptional('SELECT 1'))
  const write = () => writer.adapter.writeLock(ctx => ctx.execute('INSERT 1'))
  return {writer, reader, read, write}
}

describe('catchUpReadersAfterWrites', () => {
  it('reads plainly until something is written', async () => {
    const {reader, read} = pool()
    await read()
    expect(reader.sql).toEqual([QUERY])
  })

  it('catches a reader up before its first read after a write, and only that one', async () => {
    const {reader, read, write} = pool()
    await write()
    await read()
    await read()
    expect(reader.sql).toEqual([...CATCH_UP, QUERY, QUERY])
  })

  it('counts a write it only hears about as a table change', async () => {
    const {writer, reader, read} = pool()
    writer.adapter.iterateListeners(listener => listener.tablesUpdated?.({tables: ['blocks']}))
    await read()
    expect(reader.sql).toEqual([...CATCH_UP, QUERY])
  })

  it('tries again on the next read when a catch-up fails', async () => {
    const writer = makeFakeAdapter()
    const reader = makeFakeAdapter()
    let failNextCatchUp = true
    const readLock = reader.adapter.readLock.bind(reader.adapter)
    reader.adapter.readLock = <T>(fn: (ctx: LockContext) => Promise<T>) => readLock(ctx => {
      const execute = ctx.execute.bind(ctx)
      ctx.execute = async (sql, params) => {
        if (sql.startsWith('SELECT 1 FROM sqlite_schema') && failNextCatchUp) {
          failNextCatchUp = false
          throw new Error('catch-up failed')
        }
        return execute(sql, params)
      }
      return fn(ctx)
    })
    catchUpReadersAfterWrites({writer: writer.adapter, additionalReaders: [reader.adapter]})
    await writer.adapter.writeLock(ctx => ctx.execute('INSERT 1'))
    const read = () => reader.adapter.readLock(ctx => ctx.getOptional('SELECT 1'))
    await expect(read()).rejects.toThrow('catch-up failed')
    await read()
    expect(reader.sql).toEqual([CATCH_UP[0], CATCH_UP[2], ...CATCH_UP, QUERY])
  })
})
