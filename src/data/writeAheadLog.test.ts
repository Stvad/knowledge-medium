// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  NOTICEABLE_LOG_BYTES,
  awaitWriteAheadHeadroom,
  checkpointResultPages,
  drainWriteAheadLog,
  onWriteAheadPause,
  runBulkWrite,
  withMainFileTurn,
  type WriteAheadPause,
} from './writeAheadLog.ts'
import { vfsCheckpointAnswer } from './test/overfullWriteAheadLog.ts'

/** SQLite's own answer in rollback-journal mode — every CoopSync device. */
const SQLITE_ROLLBACK_ANSWER = {rows: {_array: [{busy: 0, log: -1, checkpointed: -1}]}}

const FRAME_HEADER_BYTES = 32

/** A writer whose answers are scripted per statement; records every statement. */
const scriptedDb = (answers: {
  noop?: unknown
  pageSize?: number
  truncate?: () => Promise<unknown>
}) => {
  const executed: string[] = []
  const db = {
    execute: vi.fn(async (sql: string) => {
      executed.push(sql)
      if (sql === 'PRAGMA wal_checkpoint=noop') return answers.noop
      if (sql === 'PRAGMA page_size') return {rows: {_array: [{page_size: answers.pageSize ?? 4096}]}}
      if (sql === 'PRAGMA wal_checkpoint=truncate') return answers.truncate?.()
      return undefined
    }),
  }
  return {db, executed}
}

const pagesOver = (limitBytes: number, pageSize = 4096) =>
  Math.ceil(limitBytes / (pageSize + FRAME_HEADER_BYTES)) + 1

const recordPauses = () => {
  const pauses: (WriteAheadPause | null)[] = []
  const off = onWriteAheadPause(pause => { pauses.push(pause) })
  return {pauses, off}
}

afterEach(() => { vi.restoreAllMocks() })

describe('checkpointResultPages', () => {
  it('reads the VFS\'s page count, and SQLite\'s own answer as nothing outstanding', () => {
    expect(checkpointResultPages(vfsCheckpointAnswer(1234))).toBe(1234)
    expect(checkpointResultPages(SQLITE_ROLLBACK_ANSWER)).toBe(0)
  })

  it('is null for an answer it cannot read, so each caller picks its own safe side', () => {
    expect(checkpointResultPages(undefined)).toBeNull()
    expect(checkpointResultPages({rows: {_array: []}})).toBeNull()
    expect(checkpointResultPages({rows: {_array: [{n: 'many'}]}})).toBeNull()
  })
})

describe('awaitWriteAheadHeadroom', () => {
  it('lets the next batch through without checkpointing while the log is under the limit', async () => {
    const {db, executed} = scriptedDb({noop: vfsCheckpointAnswer(1000)})
    const {pauses, off} = recordPauses()

    await awaitWriteAheadHeadroom(db)
    off()

    expect(executed).not.toContain('PRAGMA wal_checkpoint=truncate')
    expect(pauses).toEqual([])
  })

  it('holds the writer in a truncate checkpoint once the log passes the limit, and says so for exactly that long', async () => {
    let finish!: () => void
    const truncating = new Promise<void>(resolve => { finish = resolve })
    const pages = pagesOver(NOTICEABLE_LOG_BYTES)
    const {db, executed} = scriptedDb({noop: vfsCheckpointAnswer(pages), truncate: () => truncating})
    const {pauses, off} = recordPauses()

    let returned = false
    const waiting = awaitWriteAheadHeadroom(db).then(() => { returned = true })
    await vi.waitFor(() => expect(executed).toContain('PRAGMA wal_checkpoint=truncate'))

    // The checkpoint waits out every read still in flight; the batch must too.
    expect(returned).toBe(false)
    expect(pauses).toEqual([{logBytes: pages * (4096 + FRAME_HEADER_BYTES)}])

    finish()
    await waiting
    off()
    expect(pauses).toEqual([{logBytes: pages * (4096 + FRAME_HEADER_BYTES)}, null])
  })

  it('waits for a copy of the main file before it takes the writer', async () => {
    let endCopy!: () => void
    const copying = withMainFileTurn(() => new Promise<void>(resolve => { endCopy = resolve }))
    await vi.waitFor(() => expect(endCopy).toBeDefined())
    const {db, executed} = scriptedDb({noop: vfsCheckpointAnswer(pagesOver(NOTICEABLE_LOG_BYTES))})
    const writeLock = vi.fn(async (fn: (tx: typeof db) => Promise<unknown>) => fn(db)) as never
    const {pauses, off} = recordPauses()

    const headroom = awaitWriteAheadHeadroom(db)
    const drain = drainWriteAheadLog({writeLock})
    await vi.waitFor(() => expect(pauses).toHaveLength(1))
    // Both have asked by now; a lock request that queued stays queued.
    await vi.waitFor(async () => expect((await navigator.locks.query()).pending).toHaveLength(2))
    expect(executed).not.toContain('PRAGMA wal_checkpoint=truncate')
    expect(writeLock).not.toHaveBeenCalled()

    endCopy()
    await Promise.all([copying, headroom, drain])
    off()
    expect(executed).toContain('PRAGMA wal_checkpoint=truncate')
    expect(writeLock).toHaveBeenCalledOnce()
  })

  it('measures the limit in bytes of the database\'s own page size', async () => {
    // Under the limit at 4 KiB pages, over it at 64 KiB.
    const pages = pagesOver(NOTICEABLE_LOG_BYTES, 65536)
    expect(pages * (4096 + FRAME_HEADER_BYTES)).toBeLessThan(NOTICEABLE_LOG_BYTES)

    const small = scriptedDb({noop: vfsCheckpointAnswer(pages), pageSize: 4096})
    await awaitWriteAheadHeadroom(small.db)
    expect(small.executed).not.toContain('PRAGMA wal_checkpoint=truncate')

    const large = scriptedDb({noop: vfsCheckpointAnswer(pages), pageSize: 65536})
    await awaitWriteAheadHeadroom(large.db)
    expect(large.executed).toContain('PRAGMA wal_checkpoint=truncate')
  })

  it('never pauses where the answer is SQLite\'s own, or unreadable', async () => {
    for (const noop of [SQLITE_ROLLBACK_ANSWER, undefined, {rows: {_array: [{n: 'many'}]}}]) {
      const {db, executed} = scriptedDb({noop})
      await awaitWriteAheadHeadroom(db)
      expect(executed).not.toContain('PRAGMA wal_checkpoint=truncate')
    }
  })

  it('resumes once, when the LAST of two overlapping pauses ends', async () => {
    // Two bulk writers can both be paused, one in its checkpoint and one waiting
    // its turn; the first to finish must not announce that writing has resumed.
    const ends: (() => void)[] = []
    const pages = pagesOver(NOTICEABLE_LOG_BYTES)
    const {db} = scriptedDb({noop: vfsCheckpointAnswer(pages), truncate: () => new Promise<void>(resolve => { ends.push(resolve) })})
    const {pauses, off} = recordPauses()

    const first = awaitWriteAheadHeadroom(db)
    const second = awaitWriteAheadHeadroom(db)
    await vi.waitFor(() => expect(pauses).toHaveLength(2))
    await vi.waitFor(() => expect(ends).toHaveLength(1))
    ends[0]!()
    await first
    expect(pauses.filter(pause => pause === null)).toEqual([])
    await vi.waitFor(() => expect(ends).toHaveLength(2))
    ends[1]!()
    await second
    off()

    expect(pauses.at(-1)).toBeNull()
    expect(pauses.filter(pause => pause === null)).toHaveLength(1)
  })

  it('reads the page size once per database', async () => {
    const {db, executed} = scriptedDb({noop: vfsCheckpointAnswer(1000)})

    await awaitWriteAheadHeadroom(db)
    await awaitWriteAheadHeadroom(db)

    expect(executed.filter(sql => sql === 'PRAGMA page_size')).toHaveLength(1)
  })

  it('never pauses on a page size it cannot read', async () => {
    const {db, executed} = scriptedDb({noop: vfsCheckpointAnswer(pagesOver(NOTICEABLE_LOG_BYTES)), pageSize: Number.NaN})

    await awaitWriteAheadHeadroom(db)

    expect(executed).not.toContain('PRAGMA wal_checkpoint=truncate')
  })

  it('a checkpoint that fails does not fail the write it was protecting', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const {db} = scriptedDb({
      noop: vfsCheckpointAnswer(pagesOver(NOTICEABLE_LOG_BYTES)),
      truncate: () => Promise.reject(new Error('checkpoint failed')),
    })
    const {pauses, off} = recordPauses()

    await expect(awaitWriteAheadHeadroom(db)).resolves.toBeUndefined()
    off()

    expect(pauses.at(-1)).toBeNull()
    expect(console.warn).toHaveBeenCalled()
  })
})

/**
 * The rules of wa-sqlite 1.7.0's `WriteAhead.js` that decide which log file
 * holds bytes, as a model the drain's statements can be replayed against:
 *
 *  - A write first swaps to the other file, but only when the un-checkpointed
 *    page count has reached `journal_size_limit` (≤ 0 means 1000) AND the
 *    other file is empty (`write`, `#isInactiveFileEmpty`).
 *  - After each commit a PASSIVE checkpoint copies the inactive file's
 *    transactions and truncates that file — unless a read is still in flight
 *    (`checkpoint` with `isPassive`).
 *  - A TRUNCATE checkpoint first waits out every read, then copies every
 *    transaction in both files, and truncates only the INACTIVE one.
 *
 * So the active file keeps whatever bytes it has until a swap moves the writer
 * off it. The model leaves out what the drain cannot change: transaction ids,
 * page contents, which reader holds what.
 */
class WriteAheadModel {
  static readonly FILE_HEADER = 32
  static readonly FRAME = 4096 + FRAME_HEADER_BYTES
  readonly files: {bytes: number; pendingPages: number}[]
  active: number
  journalSizeLimit = -1
  readHeld: boolean

  constructor(state: {files: {bytes: number; pendingPages: number}[]; active: number; readHeld: boolean}) {
    this.files = state.files.map(file => ({...file}))
    this.active = state.active
    this.readHeld = state.readHeld
  }

  get inactive() { return this.files[1 - this.active]! }
  get pendingPages() { return this.files.reduce((sum, file) => sum + file.pendingPages, 0) }

  write(pages: number): void {
    const limit = this.journalSizeLimit > 0 ? this.journalSizeLimit : 1000
    if (this.pendingPages >= limit && this.inactive.bytes === 0) {
      this.active = 1 - this.active
      this.files[this.active] = {bytes: WriteAheadModel.FILE_HEADER, pendingPages: 0}
    }
    const file = this.files[this.active]!
    file.bytes += pages * WriteAheadModel.FRAME
    file.pendingPages += pages
    if (!this.readHeld && this.inactive.pendingPages > 0) {
      this.inactive.pendingPages = 0
      this.inactive.bytes = 0
    }
  }

  truncateCheckpoint(): void {
    this.readHeld = false
    for (const file of this.files) file.pendingPages = 0
    this.inactive.bytes = 0
  }

  /** One lease on the writer, as PowerSync's `writeLock` hands out. */
  writeLock = async <T,>(fn: (tx: {execute: (sql: string) => Promise<unknown>}) => Promise<T>): Promise<T> =>
    fn({execute: this.execute})

  execute = async (sql: string): Promise<unknown> => {
    const limit = /^PRAGMA journal_size_limit=(-?\d+)$/.exec(sql)
    if (limit) { this.journalSizeLimit = Number(limit[1]); return undefined }
    if (sql === 'PRAGMA wal_checkpoint=truncate') { this.truncateCheckpoint(); return undefined }
    if (sql === 'PRAGMA wal_checkpoint=noop') return vfsCheckpointAnswer(this.pendingPages)
    if (/^(INSERT|UPDATE|DELETE)\b/.test(sql)) {
      // Page 1 (the change counter) plus the leaf the row lives on.
      this.write(2)
      return undefined
    }
    throw new Error(`the model does not know: ${sql}`)
  }
}

describe('drainWriteAheadLog', () => {
  const GB = 1024 ** 3
  // Where a held read leaves things: the writer stuck on a file of
  // gigabytes, the other file still owed to a checkpoint the read blocked.
  const afterAHeldRead = {
    files: [{bytes: 5_000_000, pendingPages: 1_200}, {bytes: 1.8 * GB, pendingPages: 400_000}],
    active: 1,
    readHeld: true,
  }

  it('leaves both log files small, however large the active one was', async () => {
    const model = new WriteAheadModel(afterAHeldRead)

    await drainWriteAheadLog(model)

    expect(model.files[model.active]!.bytes).toBeLessThan(64 * 1024)
    expect(model.inactive.bytes).toBe(0)
    expect(model.pendingPages).toBe(0)
  })

  it('also when the read had ended before the drain began', async () => {
    const model = new WriteAheadModel({...afterAHeldRead, readHeld: false})

    await drainWriteAheadLog(model)

    expect(model.files[model.active]!.bytes).toBeLessThan(64 * 1024)
    expect(model.inactive.bytes).toBe(0)
  })

  it('hands the writer back its normal swap threshold', async () => {
    const model = new WriteAheadModel(afterAHeldRead)

    await drainWriteAheadLog(model)

    expect(model.journalSizeLimit).toBeLessThanOrEqual(0)
  })

  it('hands it back even when a write fails partway', async () => {
    const model = new WriteAheadModel(afterAHeldRead)
    const execute = model.execute
    const db = {
      writeLock: <T,>(fn: (tx: {execute: (sql: string) => Promise<unknown>}) => Promise<T>) => fn({
        execute: async (sql: string) => {
          if (sql.startsWith('DELETE')) throw new Error('disk full')
          return execute(sql)
        },
      }),
    }

    await expect(drainWriteAheadLog(db)).rejects.toThrow('disk full')

    expect(model.journalSizeLimit).toBeLessThanOrEqual(0)
  })

  it('holds the writer throughout, so another connection cannot checkpoint between its writes', async () => {
    // A checkpoint landing between the two writes empties the log the first
    // one left, so the second finds nothing pending and does not swap.
    const model = new WriteAheadModel(afterAHeldRead)
    const db = {
      writeLock: model.writeLock,
      // Outside the lease, another tab's writer gets in first.
      execute: async (sql: string) => { model.truncateCheckpoint(); return model.execute(sql) },
    }

    await drainWriteAheadLog(db)

    expect(model.files[model.active]!.bytes).toBeLessThan(64 * 1024)
  })
})

describe('runBulkWrite', () => {
  const lockedDb = () => {
    const statements: string[] = []
    const db = {
      writeLock: async <T,>(fn: (tx: {execute: (sql: string) => Promise<unknown>}) => Promise<T>): Promise<T> =>
        fn({execute: async (sql: string) => { statements.push(sql); return undefined }}),
    }
    return {db, drained: () => statements.includes('PRAGMA journal_size_limit=1')}
  }
  const quiet = () => {}

  it('drains the log once the write ends', async () => {
    const {db, drained} = lockedDb()

    await expect(runBulkWrite(db, quiet, async () => 'written')).resolves.toBe('written')

    expect(drained()).toBe(true)
  })

  it('drains it when the write throws partway, and keeps the write\'s error', async () => {
    const {db, drained} = lockedDb()

    await expect(runBulkWrite(db, quiet, async () => { throw new Error('chunk 3 failed') }))
      .rejects.toThrow('chunk 3 failed')

    expect(drained()).toBe(true)
  })

  it('a drain that fails does not replace the write\'s outcome', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const failing = {writeLock: async () => { throw new Error('database is locked') }}

    await expect(runBulkWrite(failing, quiet, async () => 'written')).resolves.toBe('written')
    expect(console.warn).toHaveBeenCalled()
  })

  it('a status line that throws neither skips the drain nor replaces the outcome', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    const {db, drained} = lockedDb()
    const say = (line: string | null) => { if (line !== null) throw new Error('progress sink closed') }

    await expect(runBulkWrite(db, say, async () => 'written')).resolves.toBe('written')

    expect(drained()).toBe(true)
  })

  it('says why it paused, when it resumed and that it is draining — pauses only while the write runs', async () => {
    const {db} = lockedDb()
    const heard: (string | null)[] = []
    const pausing = scriptedDb({noop: vfsCheckpointAnswer(pagesOver(NOTICEABLE_LOG_BYTES))})

    await runBulkWrite(db, line => heard.push(line), async () => {
      await awaitWriteAheadHeadroom(pausing.db)
    })
    await awaitWriteAheadHeadroom(pausing.db)

    expect(heard).toEqual([expect.stringMatching(/^Paused/), null, expect.stringMatching(/pending changes into the database file/)])
  })
})
