const PROBE_TABLE = 'read_after_write_probe'

const activeDb = () => {
  const repo = window.__omniliner?.repo
  if (!repo) throw new Error('The app has no repo')
  return repo.db
}

export interface ReadAfterWriteResult {
  /** Reads that ran right after their row's write transaction resolved. */
  reads: number
  /** Of those, the reads that did not find the row. */
  misses: number
  /** Of the misses, the ones the writer connection could see: a miss the
   *  writer cannot see either would be a lost write, not a stale reader. */
  missesTheWriterSaw: number
}

let nextProbeId = 0

/**
 * `workers` loops side by side, each committing a row in its own write
 * transaction and reading it straight back. While one loop holds the writer,
 * the others' reads go to a reader connection.
 */
export async function readAfterWrite(workers: number, iterations: number): Promise<ReadAfterWriteResult> {
  const db = activeDb()
  await db.execute(`CREATE TABLE IF NOT EXISTS ${PROBE_TABLE} (id INTEGER PRIMARY KEY)`)
  const select = `SELECT id FROM ${PROBE_TABLE} WHERE id = ?`
  const result: ReadAfterWriteResult = {reads: 0, misses: 0, missesTheWriterSaw: 0}
  await Promise.all(Array.from({length: workers}, async () => {
    for (let i = 0; i < iterations; i++) {
      const id = nextProbeId++
      await db.writeTransaction(tx => tx.execute(`INSERT INTO ${PROBE_TABLE} (id) VALUES (?)`, [id]))
      const row = await db.getOptional(select, [id])
      result.reads += 1
      if (row !== null) continue
      result.misses += 1
      if (await db.writeLock(tx => tx.getOptional(select, [id])) !== null) result.missesTheWriterSaw += 1
    }
  }))
  return result
}

/** Whether the database runs on `OPFSWriteAheadVFS`, the one VFS with reader
 *  connections beside the writer. Only it answers this pragma. */
export async function usesWriteAheadVfs(): Promise<boolean> {
  return (await activeDb().writeLock(tx => tx.getOptional('PRAGMA wal_read_latest'))) !== null
}

/** `PRAGMA cache_size` on the writer and on a reader. The read is sent while a
 *  write lock is held, so the pool has only a reader to give it. */
export async function cacheSizeByConnection(): Promise<{writer: number, reader: number}> {
  const db = activeDb()
  const cacheSize = async (tx: {get: <T>(sql: string) => Promise<T>}) =>
    (await tx.get<{cache_size: number}>('PRAGMA cache_size')).cache_size
  let entered!: () => void
  const writerHeld = new Promise<void>(resolve => { entered = resolve })
  let release!: () => void
  const released = new Promise<void>(resolve => { release = resolve })
  const writer = db.writeLock(async tx => {
    const size = await cacheSize(tx)
    entered()
    await released
    return size
  })
  await writerHeld
  let reader: number
  try {
    reader = await db.readLock(cacheSize)
  } finally {
    release()
  }
  return {writer: await writer, reader}
}
