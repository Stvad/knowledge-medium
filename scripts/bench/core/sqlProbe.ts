/** Counts every statement a Repo sends its database, and keeps them apart by
 *  text so a case can say which statement it paid for. */

import type {PowerSyncDb} from '@/data/internals/commitPipeline.js'
import type {Probe} from './measure.js'

/** `tx` inside a write transaction, `read` on the read connection. */
type Lane = 'tx' | 'read'

/** One answered statement. */
export interface Statement {
  sql: string
  rows: number
  /** Issue to completion, queueing included. */
  ms: number
}

export interface StatementTally extends Statement {
  lane: Lane
  calls: number
}

const STATEMENT_METHODS = new Set(['execute', 'getAll', 'getOptional', 'get'])

type Call = (sql: string, params?: unknown[]) => Promise<unknown>

/** Statements that differ only in how many values they bind are one statement. */
export const normalizeSql = (sql: string): string => sql.replace(/\s+/g, ' ').trim()
  .replace(/\((\s*\?\s*,?)+\)/g, '(?…)')
  .replace(/(\(\?…\)\s*,\s*)+\(\?…\)/g, '(?…)…')

/** One tally for each lane and text, most calls first. */
export const tally = (statements: Iterable<Statement & {lane: Lane}>): StatementTally[] => {
  const tallies = new Map<string, StatementTally>()
  for (const {lane, sql, rows, ms} of statements) {
    const text = normalizeSql(sql)
    const key = `${lane}\0${text}`
    const seen = tallies.get(key) ?? {lane, sql: text, calls: 0, rows: 0, ms: 0}
    tallies.set(key, {...seen, calls: seen.calls + 1, rows: seen.rows + rows, ms: seen.ms + ms})
  }
  return [...tallies.values()].sort((a, b) => b.calls - a.calls || b.ms - a.ms)
}

export const showTally = ({lane, calls, rows, ms, sql}: StatementTally): string =>
  `${lane} ×${calls} rows=${rows} ${ms.toFixed(1)}ms  ${sql.slice(0, 300)}`

const rowsOf = (result: unknown): number => {
  if (Array.isArray(result)) return result.length
  const rows = (result as {rows?: {length?: number}} | null)?.rows
  return rows ? rows.length ?? 0 : result ? 1 : 0
}

export class SqlProbe implements Probe {
  /** Told of every statement on the read connection as it is answered, in the
   *  async context that sent it. */
  onRead?: (statement: Statement, params: readonly unknown[]) => void
  private sent: (Statement & {lane: Lane})[] = []
  private transactions = 0
  private repeated = 0
  private counting = false

  start(): void {
    this.sent = []
    this.transactions = 0
    this.repeated = 0
    this.counting = true
  }

  stop(): Record<string, number> {
    this.counting = false
    return {
      txs: this.transactions,
      txStatements: this.sent.filter(({lane}) => lane === 'tx').length,
      /** Reads a transaction had already sent with the same values. */
      txRepeatedReads: this.repeated,
      reads: this.sent.filter(({lane}) => lane === 'read').length,
      rowsRead: this.sent.reduce((total, {rows}) => total + rows, 0),
    }
  }

  /** The last repetition's statements, most calls first. */
  statements(): StatementTally[] {
    return tally(this.sent)
  }

  explain(): string[] {
    return this.statements().map(showTally)
  }

  private count<T extends object>(target: T, lane: Lane): T {
    const asked = new Set<string>()
    return new Proxy(target, {
      get: (inner, key) => {
        const value = Reflect.get(inner, key, inner) as unknown
        if (typeof value !== 'function') return value
        if (STATEMENT_METHODS.has(key as string)) {
          return async (sql: string, params?: unknown[]) => {
            if (lane === 'tx' && this.counting && key !== 'execute') {
              const read = JSON.stringify([sql, params])
              if (asked.has(read)) this.repeated++
              asked.add(read)
            }
            const started = performance.now()
            const result = await (value as Call).call(inner, sql, params)
            const statement = {sql, rows: rowsOf(result), ms: performance.now() - started}
            if (this.counting) this.sent.push({...statement, lane})
            if (lane === 'read') this.onRead?.(statement, params ?? [])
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

  /** `db`, with everything sent through the returned handle counted. Hand it to
   *  the Repo; harness queries go to the original so they stay out. */
  wrap<Db extends PowerSyncDb>(db: Db): Db {
    return this.count(db, 'read')
  }
}
