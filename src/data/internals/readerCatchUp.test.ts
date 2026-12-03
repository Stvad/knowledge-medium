// @vitest-environment node
/**
 * Which reads run with `wal_read_latest` on. Whether the pragma closes the gap
 * on the real database is `src/data/test/readAfterWrite.browser.test.ts`; this
 * file covers the cases that test cannot reach, such as a write that bypasses
 * this tab's write lock.
 */
import { describe, expect, it } from 'vitest'
import { makeFakeAdapter } from '@/data/test/fakePowerSyncStack'
import { catchUpReadersAfterWrites } from './readerCatchUp'

const ON = 'read:execute:PRAGMA wal_read_latest=1'
const OFF = 'read:execute:PRAGMA wal_read_latest=0'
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

  it('catches a reader up on its first read after a write, and only that one', async () => {
    const {reader, read, write} = pool()
    await write()
    await read()
    await read()
    expect(reader.sql).toEqual([ON, QUERY, OFF, QUERY])
  })

  it('counts a write it only hears about as a table change', async () => {
    const {writer, reader, read} = pool()
    writer.adapter.iterateListeners(listener => listener.tablesUpdated?.({tables: ['blocks']}))
    await read()
    expect(reader.sql).toEqual([ON, QUERY, OFF])
  })

  it('catches up again after a read body that threw', async () => {
    const {reader, read, write} = pool()
    await write()
    await expect(reader.adapter.readLock(() => Promise.reject(new Error('boom')))).rejects.toThrow('boom')
    await read()
    expect(reader.sql).toEqual([ON, OFF, ON, QUERY, OFF])
  })
})
