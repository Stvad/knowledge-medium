import type { DBAdapter, DBLockOptions, LockContext } from '@powersync/common'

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
 * broadcast ahead of the next request this tab sends the reader. A read that
 * follows an awaited write can therefore miss it: `repo.load` reports a live
 * block missing, and a validation refuses an operation on a row that exists.
 *
 * `PRAGMA wal_read_latest=1` makes a read scan the log for commits it has not
 * heard about. It is switched on for a reader's first read after a write rather
 * than left on: left on, every read also rescans every page a transaction still
 * in flight has written, so reads during one large write each take seconds.
 *
 * A write counts once this tab's write lock is released on it, which is before
 * its caller's `await` resumes; writes this tab's lock never sees, such as the
 * shared sync worker's, count when their table-change notice arrives. Another
 * tab's writes reach this tab's readers only through the broadcast, as before.
 */
export const catchUpReadersAfterWrites = (pool: ConnectionPool): void => {
  let writes = 0
  const countWrite = () => { writes += 1 }
  pool.writer.registerListener({tablesUpdated: countWrite})
  const writeLock = pool.writer.writeLock.bind(pool.writer)
  pool.writer.writeLock = <T>(fn: (ctx: LockContext) => Promise<T>, options?: DBLockOptions) =>
    writeLock(fn, options).finally(countWrite)

  for (const reader of pool.additionalReaders) {
    let writesSeen = 0
    const readLock = reader.readLock.bind(reader)
    reader.readLock = <T>(fn: (ctx: LockContext) => Promise<T>, options?: DBLockOptions) =>
      readLock(async ctx => {
        if (writesSeen === writes) return fn(ctx)
        const target = writes
        await ctx.execute('PRAGMA wal_read_latest=1')
        let result: T
        try {
          result = await fn(ctx)
        } finally {
          await ctx.execute('PRAGMA wal_read_latest=0')
        }
        // Only once a read has run: the pragma takes effect at the next read
        // transaction, and a body that threw may not have started one.
        writesSeen = target
        return result
      }, options)
  }
}
