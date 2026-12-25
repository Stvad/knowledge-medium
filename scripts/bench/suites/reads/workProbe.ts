/**
 * How much work SQLite did for a case's reads: virtual-machine steps, which
 * move with the rows a plan visits and not with the machine's load. A result
 * row count cannot say that: a query returning ten rows may have read them all.
 * And how many distinct pages of the file those reads touch, each a disk read
 * on a device whose cache does not hold them.
 *
 * The PowerSync driver does not expose statement counters, so the probe records
 * each read a Repo sends and runs it again on a connection of its own, opened
 * with `better-sqlite3` (the engine under that driver) on the same file. Each
 * distinct read is replayed once: the case must not write. Work inside FTS5's
 * own b-trees is not in the count; the rows it yields are.
 */

import {join} from 'node:path'
import Database from 'better-sqlite3'
import type {Probe} from '../../core/measure.js'
import {sqliteExtension} from '../../core/sqliteExtension.js'
import {normalizeSql, showTally, type SqlProbe} from '../../core/sqlProbe.js'

interface Work {
  steps: number
  scanned: number
  sorts: number
  autoIndexed: number
}

interface Read {
  sql: string
  params: unknown[]
}

/** Larger than any graph here, so a page is missed once. */
const CACHE_KB = 4_000_000

/** Counts what `sql` does, and the work under it. */
export class WorkProbe implements Probe {
  private readonly db: Database.Database
  private readonly prepared = new Map<string, Database.Statement>()
  private readonly known = new Map<string, Work>()
  private readonly knownPages = new Map<string, number>()
  private issued: Read[] = []

  /** `dir` holds the database `sql` watches. */
  constructor(dir: string, private readonly sql: SqlProbe) {
    this.db = new Database(join(dir, 'test.db'), {readonly: true})
    this.db.loadExtension(sqliteExtension(join(import.meta.dirname, 'stmtwork.c')))
    this.db.pragma(`cache_size = -${CACHE_KB}`)
    sql.onRead = ({sql: text}, params) => {
      this.issued.push({sql: text, params: params.map(p => typeof p === 'boolean' ? Number(p) : p ?? null)})
    }
  }

  start(): void {
    this.issued = []
    this.sql.start()
  }

  stop(): Record<string, number> {
    const total: Work = {steps: 0, scanned: 0, sorts: 0, autoIndexed: 0}
    for (const {sql, params} of this.issued) {
      const work = this.work(sql, params)
      for (const key of Object.keys(total) as (keyof Work)[]) total[key] += work[key]
    }
    return {
      ...this.sql.stop(),
      'sqlite.steps': total.steps,
      'sqlite.fullScanRows': total.scanned,
      'sqlite.sorts': total.sorts,
      'sqlite.autoIndexRows': total.autoIndexed,
      'sqlite.pages': this.pages(this.issued),
    }
  }

  /** Each statement with its steps and query plan. */
  explain(): string[] {
    return this.sql.statements().flatMap(statement => {
      const reads = this.issued.filter(read => normalizeSql(read.sql) === statement.sql)
      if (reads.length === 0) return [showTally(statement)]
      const steps = reads.reduce((total, {sql, params}) => total + this.work(sql, params).steps, 0)
      const plan = this.db.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).all(...reads[0].params) as {detail: string}[]
      return [showTally(statement), `    ${steps} steps, ${this.pages(reads)} pages`, ...plan.map(row => `    ${row.detail}`)]
    })
  }

  close(): void {
    this.db.close()
  }

  /** Takes the statement's counters every time: they add up otherwise, into the
   *  next read with the same text. */
  private replay({sql, params}: Read): Work {
    const statement = this.prepared.get(sql) ?? this.db.prepare(sql)
    this.prepared.set(sql, statement)
    statement.all(...params)
    const {work} = this.db.prepare('SELECT km_stmt_work(?) AS work').get(sql) as {work: string}
    const [steps, scanned, sorts, autoIndexed] = JSON.parse(work) as number[]
    return {steps, scanned, sorts, autoIndexed}
  }

  /** Pages of the file these reads touch, a page two of them share once. */
  private pages(reads: readonly Read[]): number {
    const distinct = new Map(reads.map(read => [JSON.stringify([read.sql, read.params]), read]))
    const key = [...distinct.keys()].sort().join('\n')
    const known = this.knownPages.get(key)
    if (known !== undefined) return known
    const dropCache = this.db.prepare('SELECT km_drop_cache()').pluck()
    dropCache.get()
    for (const read of distinct.values()) this.replay(read)
    const pages = dropCache.get() as number
    this.knownPages.set(key, pages)
    return pages
  }

  private work(sql: string, params: unknown[]): Work {
    const key = JSON.stringify([sql, params])
    const known = this.known.get(key)
    if (known) return known
    const result = this.replay({sql, params})
    this.known.set(key, result)
    return result
  }
}
