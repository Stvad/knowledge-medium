import type { DBAdapter } from '@powersync/common'
import type { Lock } from './poolInstrumentation.js'

export interface ConnectionPool {
  writer: DBAdapter
  additionalReaders: DBAdapter[]
}

/**
 * Makes a read on a reader connection see every write that had committed on the
 * writer connection when the read was sent.
 *
 * `OPFSWriteAheadVFS` moves a reader's view of the log forward when the writer's
 * broadcast of a commit reaches that reader's worker, and nothing orders that
 * broadcast ahead of the next request this tab sends the reader.
 *
 * So a reader's first read after a write first catches up: one read of the
 * schema with `PRAGMA wal_read_latest` on, which scans the log for commits the
 * reader has not heard about. The pragma is not left on, because then every
 * read would also rescan every page an in-flight transaction has written; a
 * catch-up that overlaps such a transaction pays that scan, once. The
 * catch-up is its own statement rather than the caller's, because a statement
 * that touches no table takes no read lock and so moves no view.
 *
 * A write counts once this tab's write lock is released on it, which is before
 * its caller's `await` resumes, or once its table-change notice arrives: writes
 * that bypass this tab's lock, such as the shared sync worker's or another
 * tab's, are counted then. A read started on sync status alone, before that
 * notice arrives, is not ordered after the write.
 */
export const catchUpReadersAfterWrites = (pool: ConnectionPool): void => {
  let writes = 0
  const countWrite = () => { writes += 1 }
  pool.writer.registerListener({tablesUpdated: countWrite})
  const writeLock = pool.writer.writeLock.bind(pool.writer)
  const countedWriteLock: Lock = (fn, options) => writeLock(fn, options).finally(countWrite)
  pool.writer.writeLock = countedWriteLock

  for (const reader of pool.additionalReaders) {
    let writesSeen = 0
    const readLock = reader.readLock.bind(reader)
    const caughtUpReadLock: Lock = (fn, options) => readLock(async ctx => {
      if (writesSeen !== writes) {
        const target = writes
        await ctx.execute('PRAGMA wal_read_latest=1')
        try {
          await ctx.execute('SELECT 1 FROM sqlite_schema LIMIT 1')
        } finally {
          await ctx.execute('PRAGMA wal_read_latest=0')
        }
        writesSeen = target
      }
      return fn(ctx)
    }, options)
    reader.readLock = caughtUpReadLock
  }
}
