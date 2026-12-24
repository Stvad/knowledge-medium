/**
 * How much work SQLite did for a case's reads: virtual-machine steps, which
 * move with the rows a plan visits and not with the machine's load. A result
 * row count cannot say that: a query returning ten rows may have read them all.
 *
 * The PowerSync driver does not expose statement counters, so the probe records
 * each read a Repo sends and runs it again on a connection of its own, opened
 * with `better-sqlite3` (the engine under that driver) on the same file. Each
 * distinct read is replayed once: the case must not write. Work inside FTS5's
 * own b-trees is not in the count; the rows it yields are.
 */

import {execFileSync} from 'node:child_process'
import {createRequire} from 'node:module'
import {existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, statSync} from 'node:fs'
import {dirname, join} from 'node:path'
import Database from 'better-sqlite3'
import type {PowerSyncDb} from '@/data/internals/commitPipeline.js'
import type {Probe} from '../../core/measure.js'
import {cacheRoot} from '../../core/cacheRoot.js'
import {normalizeSql, type StatementTally} from '../../core/sqlProbe.js'

const SOURCE = join(import.meta.dirname, 'stmtwork.c')
const BUILD = join(cacheRoot('extensions'), 'stmtwork.dylib')

/** Built to a private name first, so two runs never load half a file. The
 *  header is the one `better-sqlite3` vendors: Apple's omits the extension API. */
const extension = (): string => {
  if (existsSync(BUILD) && statSync(BUILD).mtimeMs >= statSync(SOURCE).mtimeMs) return BUILD
  const header = join(dirname(createRequire(import.meta.url).resolve('better-sqlite3/package.json')), 'deps/sqlite3')
  mkdirSync(dirname(BUILD), {recursive: true})
  const partial = join(mkdtempSync(`${BUILD}-`), 'stmtwork')
  const flags = process.platform === 'darwin' ? ['-dynamiclib', '-undefined', 'dynamic_lookup'] : ['-shared']
  execFileSync('cc', ['-O2', '-fPIC', ...flags, `-I${header}`, SOURCE, '-o', partial])
  renameSync(partial, BUILD)
  rmSync(dirname(partial), {recursive: true})
  return BUILD
}

interface Work {
  steps: number
  scanned: number
  sorts: number
  autoIndexed: number
}

const READS = new Set(['getAll', 'getOptional', 'get'])

export class WorkProbe implements Probe {
  private readonly db: Database.Database
  private readonly prepared = new Map<string, Database.Statement>()
  private readonly known = new Map<string, Work>()
  private issued: {sql: string; params: unknown[]}[] = []
  private counting = false

  constructor(dir: string) {
    this.db = new Database(join(dir, 'test.db'), {readonly: true})
    this.db.loadExtension(extension())
  }

  start(): void {
    this.issued = []
    this.counting = true
  }

  stop(): Record<string, number> {
    this.counting = false
    const total: Work = {steps: 0, scanned: 0, sorts: 0, autoIndexed: 0}
    for (const {sql, params} of this.issued) {
      const work = this.work(sql, params)
      for (const key of Object.keys(total) as (keyof Work)[]) total[key] += work[key]
    }
    return {
      'sqlite.steps': total.steps,
      'sqlite.fullScanRows': total.scanned,
      'sqlite.sorts': total.sorts,
      'sqlite.autoIndexRows': total.autoIndexed,
    }
  }

  /** The last repetition's `tallies`, each with its steps and query plan. */
  explain(tallies: readonly StatementTally[]): StatementTally[] {
    return tallies.map(tally => {
      const reads = this.issued.filter(read => normalizeSql(read.sql) === tally.sql)
      if (reads.length === 0) return tally
      const steps = reads.reduce((total, {sql, params}) => total + this.work(sql, params).steps, 0)
      const plan = this.db.prepare(`EXPLAIN QUERY PLAN ${reads[0].sql}`).all(...reads[0].params) as {detail: string}[]
      return {...tally, detail: [`${steps} steps`, ...plan.map(row => row.detail)]}
    })
  }

  /** `db`, with the reads sent through the returned handle recorded. */
  wrap<Db extends PowerSyncDb>(db: Db): Db {
    return new Proxy(db, {
      get: (inner, key) => {
        const value = Reflect.get(inner, key, inner) as unknown
        if (typeof value !== 'function') return value
        if (!READS.has(key as string)) return value.bind(inner) as unknown
        return (sql: string, params: unknown[] = []) => {
          if (this.counting) this.issued.push({sql, params: params.map(p => typeof p === 'boolean' ? Number(p) : p ?? null)})
          return (value as (sql: string, params: unknown[]) => unknown).call(inner, sql, params)
        }
      },
    })
  }

  close(): void {
    this.db.close()
  }

  private work(sql: string, params: unknown[]): Work {
    const key = JSON.stringify([sql, params])
    const known = this.known.get(key)
    if (known) return known
    const statement = this.prepared.get(sql) ?? this.db.prepare(sql)
    this.prepared.set(sql, statement)
    statement.all(...params)
    const {work} = this.db.prepare('SELECT km_stmt_work(?) AS work').get(sql) as {work: string}
    const [steps, scanned, sorts, autoIndexed] = JSON.parse(work) as number[]
    const result = {steps, scanned, sorts, autoIndexed}
    this.known.set(key, result)
    return result
  }
}
