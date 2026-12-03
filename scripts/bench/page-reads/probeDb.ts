/**
 * A two-connection SQLite database on `node:sqlite` that counts page-cache
 * misses per statement, for the cache-bound materialization probe.
 *
 * Why not `createTestDb`: a miss count needs `sqlite3_db_status` on the very
 * connection that ran the statement, and neither PowerSync driver exposes it.
 * This opens a writer and a reader on one WAL file, as production's
 * write-ahead VFS does, loads `cachestat.c` into both, and reads the counter
 * around every call. Counts are exact and do not depend on machine load, so a
 * variant's cost is its misses per row rather than its wall time.
 */
import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {existsSync, mkdirSync, statSync} from 'node:fs'
import {dirname, join, resolve} from 'node:path'
import {DatabaseSync, type SQLInputValue, type StatementSync} from 'node:sqlite'
import type {PowerSyncDb, TxDb} from '@/data/internals/commitPipeline'

const EXTENSION_SOURCE = resolve('scripts/bench/page-reads/cachestat.c')
const EXTENSION_BUILD = resolve('tmp/page-reads/cachestat.dylib')

/** Compile the counter extension when its build is missing or older than its
 *  source. Uses the stock `sqlite3ext.h` better-sqlite3 vendors: Apple's SDK
 *  copy omits the extension API. */
const ensureExtension = (): string => {
  if (existsSync(EXTENSION_BUILD) && statSync(EXTENSION_BUILD).mtimeMs >= statSync(EXTENSION_SOURCE).mtimeMs) {
    return EXTENSION_BUILD
  }
  const require = createRequire(import.meta.url)
  const header = join(dirname(require.resolve('better-sqlite3/package.json')), 'deps/sqlite3')
  mkdirSync(dirname(EXTENSION_BUILD), {recursive: true})
  const flags = process.platform === 'darwin' ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared']
  execFileSync('cc', ['-O2', '-fPIC', ...flags, `-I${header}`, EXTENSION_SOURCE, '-o', EXTENSION_BUILD])
  return EXTENSION_BUILD
}

export type ConnectionName = 'writer' | 'reader'

export interface StatementPages {
  calls: number
  /** Page-cache misses: pages read from the file (or the WAL). */
  misses: number
  /** Pages the statement dirtied that spilled, plus those written at commit
   *  when the statement is a COMMIT. */
  writes: number
  ms: number
}

/** Misses and writes per (connection, normalized statement). */
export type PageLedger = Map<string, StatementPages>

const MISS = 1
const WRITE = 2

/** Collapses statements that differ only in their bind count, and keeps the
 *  head and the FROM/WHERE tail apart from a long column list. */
export const statementKey = (sql: string): string => {
  const flat = sql.replace(/\s+/g, ' ').trim()
    .replace(/\((\s*\?\s*,?)+\)/g, '(?…)')
    .replace(/(\(\?…\)\s*,\s*)+\(\?…\)/g, '(?…)…')
  if (flat.length <= 170) return flat
  const from = flat.search(/ (FROM|WHERE|ON CONFLICT|SET) /)
  return from > 60 ? `${flat.slice(0, 60)} …${flat.slice(from, from + 110)}` : flat.slice(0, 170)
}

class Connection {
  readonly db: DatabaseSync
  private readonly stat: StatementSync
  private readonly cache = new Map<string, StatementSync>()

  constructor(path: string, readonly name: ConnectionName, readonly ledger: PageLedger, cacheKb: number) {
    this.db = new DatabaseSync(path, {allowExtension: true})
    this.db.loadExtension(ensureExtension())
    this.db.exec(`PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA cache_size = -${cacheKb}`)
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
  run<T>(sql: string, params: unknown[] | undefined, mode: 'all' | 'run', label = sql): T {
    const missesBefore = this.counter(MISS)
    const writesBefore = this.counter(WRITE)
    const started = performance.now()
    const stmt = this.prepare(sql)
    const args = (params ?? []) as SQLInputValue[]
    const result = mode === 'all' ? stmt.all(...args) : stmt.run(...args)
    const key = `${this.name}  ${statementKey(label)}`
    const entry = this.ledger.get(key) ?? {calls: 0, misses: 0, writes: 0, ms: 0}
    entry.calls++
    entry.misses += this.counter(MISS) - missesBefore
    entry.writes += this.counter(WRITE) - writesBefore
    entry.ms += performance.now() - started
    this.ledger.set(key, entry)
    return result as T
  }

  close() { this.db.close() }
}

const executeResult = (rows: Record<string, unknown>[], changes?: {changes: number | bigint; lastInsertRowid: number | bigint}) => ({
  rows: {_array: rows, length: rows.length, item: (i: number) => rows[i]},
  rowsAffected: changes ? Number(changes.changes) : 0,
  insertId: changes ? Number(changes.lastInsertRowid) : undefined,
})

const RETURNS_ROWS = /^\s*(SELECT|WITH|PRAGMA|VALUES|EXPLAIN)\b/i

export interface ProbeDb {
  db: PowerSyncDb
  ledger: PageLedger
  writer: DatabaseSync
  reader: DatabaseSync
  close(): void
}

/**
 * Open `path` as one writer and one reader. Reads outside a transaction go to
 * the reader, as PowerSync routes `getAll` / `getOptional` / `get`;
 * `execute` and transactions go to the writer.
 */
export const openProbeDb = (path: string, writerCacheKb: number, readerCacheKb = writerCacheKb): ProbeDb => {
  const ledger: PageLedger = new Map()
  const writer = new Connection(path, 'writer', ledger, writerCacheKb)
  const reader = new Connection(path, 'reader', ledger, readerCacheKb)

  const txOn = (conn: Connection): TxDb => {
    const tx = {
      execute: async (sql: string, params?: unknown[]) => {
        if (RETURNS_ROWS.test(sql)) return executeResult(conn.run(sql, params, 'all'))
        return executeResult([], conn.run(sql, params, 'run'))
      },
      getAll: async <T>(sql: string, params?: unknown[]) => conn.run<T[]>(sql, params, 'all'),
      getOptional: async <T>(sql: string, params?: unknown[]) => conn.run<T[]>(sql, params, 'all')[0] ?? null,
      get: async <T>(sql: string, params?: unknown[]) => {
        const row = conn.run<T[]>(sql, params, 'all')[0]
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
      writer.run('BEGIN IMMEDIATE', undefined, 'run')
      try {
        const result = await fn(writerTx)
        writer.run('COMMIT', undefined, 'run')
        return result
      } catch (err) {
        writer.run('ROLLBACK', undefined, 'run')
        throw err
      }
    }),
    onChange: () => () => {},
    close: async () => {},
  } as unknown as PowerSyncDb

  return {
    db, ledger, writer: writer.db, reader: reader.db,
    close: () => { reader.close(); writer.close() },
  }
}
