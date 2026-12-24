/** Counts every statement a Repo sends its database, and keeps them apart by
 *  text so a case can say which statement it paid for. */

import type {PowerSyncDb} from '@/data/internals/commitPipeline.js'
import type {Probe} from './measure.js'

export interface StatementTally {
  sql: string
  /** `tx` inside a write transaction, `read` on the read connection. */
  lane: 'tx' | 'read'
  calls: number
  rows: number
  /** Issue to completion, queueing included. */
  ms: number
  /** Lines printed under the statement, when a suite knows more about it. */
  detail?: string[]
}

const STATEMENT_METHODS = new Set(['execute', 'getAll', 'getOptional', 'get'])

type Call = (sql: string, params?: unknown[]) => Promise<unknown>

/** Statements that differ only in how many values they bind are one statement. */
export const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
  .replace(/\((\s*\?\s*,?)+\)/g, '(?…)')
  .replace(/(\(\?…\)\s*,\s*)+\(\?…\)/g, '(?…)…')

const rowsOf = (result: unknown): number => {
  if (Array.isArray(result)) return result.length
  const rows = (result as {rows?: {length?: number}} | null)?.rows
  return rows ? rows.length ?? 0 : result ? 1 : 0
}

export class SqlProbe implements Probe {
  private tallies = new Map<string, StatementTally>()
  private transactions = 0
  private repeated = 0
  private counting = false

  start(): void {
    this.tallies = new Map()
    this.transactions = 0
    this.repeated = 0
    this.counting = true
  }

  stop(): Record<string, number> {
    this.counting = false
    const sum = (lane: StatementTally['lane'], field: 'calls' | 'rows') =>
      [...this.tallies.values()].filter(t => t.lane === lane).reduce((total, t) => total + t[field], 0)
    return {
      txs: this.transactions,
      txStatements: sum('tx', 'calls'),
      /** Reads a transaction had already sent with the same values. */
      txRepeatedReads: this.repeated,
      reads: sum('read', 'calls'),
      rowsRead: sum('tx', 'rows') + sum('read', 'rows'),
    }
  }

  /** The last repetition's statements, most calls first. */
  statements(): StatementTally[] {
    return [...this.tallies.values()].sort((a, b) => b.calls - a.calls || b.ms - a.ms)
  }

  private count<T extends object>(target: T, lane: StatementTally['lane']): T {
    const sent = new Set<string>()
    return new Proxy(target, {
      get: (inner, key) => {
        const value = Reflect.get(inner, key, inner) as unknown
        if (typeof value !== 'function') return value
        if (STATEMENT_METHODS.has(key as string)) {
          return async (sql: string, params?: unknown[]) => {
            if (lane === 'tx' && this.counting && key !== 'execute') {
              const read = JSON.stringify([sql, params])
              if (sent.has(read)) this.repeated++
              sent.add(read)
            }
            const started = performance.now()
            const result = await (value as Call).call(inner, sql, params)
            this.record(lane, sql, rowsOf(result), performance.now() - started)
            return result
          }
        }
        if (key === 'writeTransaction' || key === 'writeLock' || key === 'readTransaction' || key === 'readLock') {
          const write = key.startsWith('write')
          return (fn: (tx: object) => unknown, ...rest: unknown[]) => {
            if (write && this.counting) this.transactions++
            return (value as (...args: unknown[]) => unknown)
              .call(inner, (tx: object) => fn(this.count(tx, write ? 'tx' : 'read')), ...rest)
          }
        }
        return value.bind(inner) as unknown
      },
    })
  }

  private record(lane: StatementTally['lane'], sql: string, rows: number, ms: number): void {
    if (!this.counting) return
    const text = normalizeSql(sql)
    const key = `${lane}\0${text}`
    const tally = this.tallies.get(key) ?? {sql: text, lane, calls: 0, rows: 0, ms: 0}
    tally.calls++
    tally.rows += rows
    tally.ms += ms
    this.tallies.set(key, tally)
  }

  /** `db`, with everything sent through the returned handle counted. Hand it to
   *  the Repo; harness queries go to the original so they stay out. */
  wrap<Db extends PowerSyncDb>(db: Db): Db {
    return this.count(db, 'read')
  }
}
