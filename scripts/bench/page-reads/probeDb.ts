/**
 * A two-connection SQLite database on `node:sqlite` that counts page-cache
 * misses per statement, for the cache-bound materialization probe.
 *
 * Why not `createTestDb`: a miss count needs `sqlite3_db_status` on the very
 * connection that ran the statement, and neither PowerSync driver exposes it.
 * This opens a writer and a reader on one file, as Chromium's write-ahead VFS
 * does, in its journal mode (rollback, not WAL: that VFS refuses WAL files and
 * keeps its own log under SQLite), loads `cachestat.c` into both, and reads the
 * counters around every call.
 */
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {existsSync, mkdirSync, renameSync, statSync} from 'node:fs'
import {dirname, join} from 'node:path'
import {fileURLToPath} from 'node:url'
import {DatabaseSync, type SQLInputValue, type StatementSync} from 'node:sqlite'
import type {PowerSyncDb} from '@/data/internals/commitPipeline'
import type {TxDb} from '@/data/internals/txEngine'

const here = dirname(fileURLToPath(import.meta.url))
const EXTENSION_SOURCE = join(here, 'cachestat.c')
const EXTENSION_BUILD = join(here, '../../../tmp/page-reads/cachestat.dylib')

/** Compile the counter extension when its build is missing or older than its
 *  source, to a temporary name first so two probes never load a half-written
 *  file. Uses the stock `sqlite3ext.h` better-sqlite3 vendors: Apple's SDK
 *  copy omits the extension API. */
const ensureExtension = (): string => {
  if (existsSync(EXTENSION_BUILD) && statSync(EXTENSION_BUILD).mtimeMs >= statSync(EXTENSION_SOURCE).mtimeMs) {
    return EXTENSION_BUILD
  }
  const require = createRequire(import.meta.url)
  const header = join(dirname(require.resolve('better-sqlite3/package.json')), 'deps/sqlite3')
  mkdirSync(dirname(EXTENSION_BUILD), {recursive: true})
  const flags = process.platform === 'darwin' ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared']
  const partial = `${EXTENSION_BUILD}.${process.pid}`
  execFileSync('cc', ['-O2', '-fPIC', ...flags, `-I${header}`, EXTENSION_SOURCE, '-o', partial])
  renameSync(partial, EXTENSION_BUILD)
  return EXTENSION_BUILD
}

type ConnectionName = 'writer' | 'reader'

interface StatementPages {
  calls: number
  /** Page-cache misses: pages read from the file or the journal. */
  misses: number
  /** Pages written: spills of dirty pages, plus the commit's writes, charged to
   *  the COMMIT inside a transaction and to the statement itself in autocommit.
   *  Journal and log I/O are not pages of the database and are not counted. */
  writes: number
  ms: number
}

/** Misses and writes per (connection, normalized statement). */
export type PageLedger = Map<string, StatementPages>

const MISS = 1
const WRITE = 2

/** Collapses statements that differ only in their bind count, and keeps the
 *  head and the FROM/WHERE tail apart from a long column list. */
const statementKey = (sql: string): string => {
  const flat = sql.replace(/\s+/g, ' ').trim()
    .replace(/\((\s*\?\s*,?)+\)/g, '(?…)')
    .replace(/(\(\?…\)\s*,\s*)+\(\?…\)/g, '(?…)…')
  if (flat.length <= 170) return flat
  const from = flat.search(/ (FROM|WHERE|ON CONFLICT|SET) /)
  return from > 60 ? `${flat.slice(0, 60)} …${flat.slice(from, from + 110)}` : flat.slice(0, 170)
}

interface RunResult {
  rows: Record<string, unknown>[]
  changes: number
  lastInsertRowid: number
}

class Connection {
  readonly db: DatabaseSync
  private readonly stat: StatementSync
  private readonly cache = new Map<string, StatementSync>()

  constructor(path: string, readonly name: ConnectionName, readonly ledger: PageLedger, cacheKb: number) {
    this.db = new DatabaseSync(path, {allowExtension: true})
    this.db.loadExtension(ensureExtension())
    this.db.exec(`PRAGMA journal_mode = DELETE; PRAGMA cache_size = -${cacheKb}`)
    this.stat = this.db.prepare('SELECT km_cache_stat(?) AS n')
  }

  private counter(op: number): number {
    return Number((this.stat.get(op) as {n: number}).n)
  }

  private prepare(sql: string): StatementSync {
    let stmt = this.cache.get(sql)
    if (!stmt) {
      stmt = this.db.prepare(sql)
      if (this.cache.size > 200) this.cache.clear()
      this.cache.set(sql, stmt)
    }
    return stmt
  }

  /** Run one statement and charge its misses and writes to the ledger. */
  run(sql: string, params?: unknown[]): RunResult {
    const missesBefore = this.counter(MISS)
    const writesBefore = this.counter(WRITE)
    const started = performance.now()
    const stmt = this.prepare(sql)
    const args = (params ?? []) as SQLInputValue[]
    let result: RunResult
    if (stmt.columns().length > 0) {
      result = {rows: stmt.all(...args) as Record<string, unknown>[], changes: 0, lastInsertRowid: 0}
    } else {
      const changes = stmt.run(...args)
      result = {rows: [], changes: Number(changes.changes), lastInsertRowid: Number(changes.lastInsertRowid)}
    }
    const key = `${this.name}  ${statementKey(sql)}`
    const entry = this.ledger.get(key) ?? {calls: 0, misses: 0, writes: 0, ms: 0}
    entry.calls++
    entry.misses += this.counter(MISS) - missesBefore
    entry.writes += this.counter(WRITE) - writesBefore
    entry.ms += performance.now() - started
    this.ledger.set(key, entry)
    return result
  }

  close() { this.db.close() }
}

export interface ProbeDb {
  db: PowerSyncDb
  ledger: PageLedger
  writer: DatabaseSync
  close(): void
}

/**
 * Open `path` as one writer and one reader. Reads outside a transaction go to
 * the reader, `execute` and transactions to the writer. PowerSync instead
 * hands a read to whichever of the two is free first; on an idle first sync
 * that is the reader.
 */
export const openProbeDb = (path: string, writerCacheKb: number, readerCacheKb = writerCacheKb): ProbeDb => {
  const ledger: PageLedger = new Map()
  const writer = new Connection(path, 'writer', ledger, writerCacheKb)
  const reader = new Connection(path, 'reader', ledger, readerCacheKb)

  const txOn = (conn: Connection): TxDb => {
    const tx = {
      execute: async (sql: string, params?: unknown[]) => {
        const {rows, changes, lastInsertRowid} = conn.run(sql, params)
        return {
          rows: {_array: rows, length: rows.length, item: (i: number) => rows[i]},
          rowsAffected: changes,
          insertId: lastInsertRowid,
        }
      },
      getAll: async (sql: string, params?: unknown[]) => conn.run(sql, params).rows,
      getOptional: async (sql: string, params?: unknown[]) => conn.run(sql, params).rows[0] ?? null,
      get: async (sql: string, params?: unknown[]) => {
        const row = conn.run(sql, params).rows[0]
        if (row === undefined) throw new Error('Result set is empty')
        return row
      },
    }
    return tx as unknown as TxDb
  }
  const writerTx = txOn(writer)
  const readerTx = txOn(reader)

  // One writer lease at a time, as PowerSync's write mutex gives.
  let writeChain: Promise<unknown> = Promise.resolve()
  const lease = <R>(fn: () => Promise<R>): Promise<R> => {
    const next = writeChain.then(fn, fn)
    writeChain = next.catch(() => {})
    return next
  }

  const db = {
    getAll: readerTx.getAll,
    getOptional: readerTx.getOptional,
    get: readerTx.get,
    execute: (sql: string, params?: unknown[]) => lease(() => writerTx.execute(sql, params)),
    writeLock: <R>(fn: (tx: TxDb) => Promise<R>) => lease(() => fn(writerTx)),
    writeTransaction: <R>(fn: (tx: TxDb) => Promise<R>) => lease(async () => {
      writer.run('BEGIN IMMEDIATE')
      try {
        const result = await fn(writerTx)
        writer.run('COMMIT')
        return result
      } catch (err) {
        // SQLite may have rolled back already; the original error is the news.
        if (writer.db.isTransaction) writer.run('ROLLBACK')
        throw err
      }
    }),
    onChange: () => () => {},
    close: async () => {},
  } as unknown as PowerSyncDb

  return {
    db, ledger, writer: writer.db,
    close: () => { reader.close(); writer.close() },
  }
}
