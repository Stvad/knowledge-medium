// @vitest-environment node
/**
 * Which reads catch up first. Whether the catch-up closes the gap on the real
 * database is `src/data/test/readAfterWrite.browser.test.ts`; this file covers
 * the cases that test cannot reach, such as a write that bypasses this tab's
 * write lock.
 */
import type { DBAdapter, LockContext } from '@powersync/common'
import { describe, expect, it } from 'vitest'
import { makeFakeAdapter } from '@/data/test/fakePowerSyncStack'
import { catchUpReadersAfterWrites } from './readerCatchUp'

const CATCH_UP_SQL = 'SELECT 1 FROM sqlite_schema LIMIT 1'
const CATCH_UP = [
  'read:execute:PRAGMA wal_read_latest=1',
  `read:execute:${CATCH_UP_SQL}`,
  'read:execute:PRAGMA wal_read_latest=0',
]
const QUERY = 'read:getOptional:SELECT 1'

/** Runs `onCatchUp` in place of the catch-up statement, before it is recorded. */
const hookCatchUp = (adapter: DBAdapter, onCatchUp: () => void) => {
  const readLock = adapter.readLock.bind(adapter)
  adapter.readLock = <T>(fn: (ctx: LockContext) => Promise<T>) => readLock(ctx => {
    const execute = ctx.execute.bind(ctx)
    ctx.execute = async (sql, params) => {
      if (sql === CATCH_UP_SQL) onCatchUp()
      return execute(sql, params)
    }
    return fn(ctx)
  })
}

const pool = (options: {onCatchUp?: () => void} = {}) => {
  const writer = makeFakeAdapter()
  const readers = [makeFakeAdapter(), makeFakeAdapter()]
  if (options.onCatchUp) hookCatchUp(readers[0].adapter, options.onCatchUp)
  catchUpReadersAfterWrites({writer: writer.adapter, additionalReaders: readers.map(r => r.adapter)})
  const read = (index = 0) => readers[index].adapter.readLock(ctx => ctx.getOptional('SELECT 1'))
  const write = () => writer.adapter.writeLock(ctx => ctx.execute('INSERT 1'))
  const tableChange = () => writer.adapter.iterateListeners(l => l.tablesUpdated?.({tables: ['blocks']}))
  return {reader: readers[0], other: readers[1], read, write, tableChange}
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

  it('catches each reader up on its own', async () => {
    const {other, read, write} = pool()
    await write()
    await read(0)
    await read(1)
    expect(other.sql).toEqual([...CATCH_UP, QUERY])
  })

  it('counts a write it only hears about as a table change', async () => {
    const {reader, read, tableChange} = pool()
    tableChange()
    await read()
    expect(reader.sql).toEqual([...CATCH_UP, QUERY])
  })

  it('catches up again for a write that lands during a catch-up', async () => {
    let landed = false
    const {reader, read, write, tableChange} = pool({onCatchUp: () => {
      if (landed) return
      landed = true
      tableChange()
    }})
    await write()
    await read()
    await read()
    expect(reader.sql).toEqual([...CATCH_UP, QUERY, ...CATCH_UP, QUERY])
  })

  it('tries again on the next read when a catch-up fails', async () => {
    let failed = false
    const {reader, read, write} = pool({onCatchUp: () => {
      if (failed) return
      failed = true
      throw new Error('catch-up failed')
    }})
    await write()
    await expect(read()).rejects.toThrow('catch-up failed')
    await read()
    expect(reader.sql).toEqual([CATCH_UP[0], CATCH_UP[2], ...CATCH_UP, QUERY])
  })
})
